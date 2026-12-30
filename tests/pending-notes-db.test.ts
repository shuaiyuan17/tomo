import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openTomoDb, TomoDb } from "../src/db/index.js";
import { PendingNotesQueue } from "../src/agent/pending-notes-queue.js";
import { EXPORTED_KEY, EXPORT_WRITING_PREFIX, exportPendingNotesToFile, parsePendingNotesFile, stagedExportPath } from "../src/sessions/pending-notes-store.js";
import * as fsUtils from "../src/fs-utils.js";
import { TranscriptFiles } from "../src/sessions/transcript-files.js";
import { makeSessionStore } from "./helpers/session-store-fixtures.js";

// Pending notes as rows in tomo.db (src/sessions/pending-notes-store.ts):
// the one-time import of _pending_notes.json, per-session writes, re-keys,
// rollback of a write that fails half-way, and a damaged database.

const ROOT = mkdtempSync(join(tmpdir(), "tomo-pending-db-"));
afterAll(() => rmSync(ROOT, { recursive: true, force: true }));
afterEach(() => vi.restoreAllMocks());
let n = 0;
function freshDir(): string {
  const dir = join(ROOT, `case-${n++}`);
  mkdirSync(dir, { recursive: true });
  return dir;
}
const legacy = (dir: string) => join(dir, "_pending_notes.json");
const filesLike = (dir: string, prefix: string) => readdirSync(dir).filter((f) => f.startsWith(prefix));
const asidesIn = (dir: string): string[] => filesLike(dir, "_pending_notes.json.corrupt-");
const markerPath = (dir: string): string => join(dir, "_pending_notes.quarantined.json");
/** Make the store's move of the pending notes file fail (an immutable file, say). */
function failPendingNotesMove(): () => void {
  const spy = vi.spyOn(TranscriptFiles.prototype, "moveWithoutClobber").mockImplementation(() => { throw Object.assign(new Error("EACCES"), { code: "EACCES" }); });
  return () => spy.mockRestore();
}
function writeLegacy(dir: string, notes: Record<string, string[]>): string {
  const text = JSON.stringify({ version: 1, notes });
  writeFileSync(legacy(dir), text);
  return text;
}
/** Rows as stored, read straight from the database. */
function rows(dir: string): Array<{ session_key: string; position: number; note: string }> {
  const db = openTomoDb(join(dir, "tomo.db"), { readOnly: true });
  try {
    return db.all("SELECT session_key, position, note FROM pending_notes ORDER BY session_key, position");
  } finally {
    db.close();
  }
}

describe("importing _pending_notes.json", () => {
  it("imports every session's notes in order, renames the file, and never reads it again", () => {
    const dir = freshDir();
    const text = writeLegacy(dir, { "dm:alice": ["a1", "a2"], "telegram:-9": ["g1"] });
    const store = makeSessionStore(dir);
    expect(store.getPendingNotes("dm:alice")).toEqual(["a1", "a2"]);
    expect(store.getPendingNotes("telegram:-9")).toEqual(["g1"]);
    expect(existsSync(legacy(dir))).toBe(false);
    const migrated = filesLike(dir, "_pending_notes.json.migrated-");
    expect(migrated).toHaveLength(1);
    expect(readFileSync(join(dir, migrated[0]), "utf8")).toBe(text);
    // Writes go to the database only: no file appears again (no dual write).
    store.setPendingNotes("dm:alice", ["a1"]);
    expect(existsSync(legacy(dir))).toBe(false);
    expect(makeSessionStore(dir).getPendingNotes("dm:alice")).toEqual(["a1"]);
  });

  it("a crash after the import committed but before the rename imports nothing twice", () => {
    const dir = freshDir();
    writeLegacy(dir, { "dm:alice": ["only once"] });
    const first = makeSessionStore(dir);
    // The rename fails (a crash at that point leaves the same state).
    const spy = vi.spyOn(TranscriptFiles.prototype, "moveWithoutClobber").mockImplementation(() => { throw new Error("EIO"); });
    expect(first.getPendingNotes("dm:alice")).toEqual(["only once"]);
    expect(existsSync(legacy(dir))).toBe(true);
    // The note was delivered and settled before the restart.
    first.setPendingNotes("dm:alice", []);
    spy.mockRestore();

    const second = makeSessionStore(dir);
    expect(second.getPendingNotes("dm:alice")).toEqual([]);
    expect(existsSync(legacy(dir))).toBe(false);
    expect(filesLike(dir, "_pending_notes.json.migrated-")).toHaveLength(1);
  });

  it("a file written later (an older Tomo ran after a rollback) replaces the table", () => {
    const dir = freshDir();
    writeLegacy(dir, { "dm:alice": ["from the first upgrade"] });
    makeSessionStore(dir).getPendingNotes("dm:alice");
    // The older Tomo read its exported file, delivered that note and queued another.
    writeLegacy(dir, { "dm:bob": ["queued by the older Tomo"] });
    const store = makeSessionStore(dir);
    expect(store.getPendingNotes("dm:alice")).toEqual([]);
    expect(store.getPendingNotes("dm:bob")).toEqual(["queued by the older Tomo"]);
    expect(filesLike(dir, "_pending_notes.json.migrated-")).toHaveLength(2);
  });

  it("a later file with the same bytes as an earlier import is still imported", () => {
    const dir = freshDir();
    writeLegacy(dir, { "dm:alice": ["same"] });
    const store = makeSessionStore(dir);
    expect(store.getPendingNotes("dm:alice")).toEqual(["same"]);
    store.setPendingNotes("dm:alice", []); // delivered
    // After a rollback an older Tomo happens to write the very same file again.
    writeLegacy(dir, { "dm:alice": ["same"] });
    expect(makeSessionStore(dir).getPendingNotes("dm:alice")).toEqual(["same"]);
  });

  it("an import that fails half-way leaves the table and the file as they were", () => {
    const dir = freshDir();
    makeSessionStore(dir).setPendingNotes("dm:carol", ["already here"]);
    writeLegacy(dir, { "dm:alice": ["a1", "a2"], "dm:bob": ["b1"] });
    const real = TomoDb.prototype.run;
    let inserts = 0;
    vi.spyOn(TomoDb.prototype, "run").mockImplementation(function (this: TomoDb, sql: string, ...params) {
      if (sql.startsWith("INSERT INTO pending_notes") && ++inserts === 3) throw new Error("disk full");
      return real.call(this, sql, ...params);
    });
    expect(() => makeSessionStore(dir).getPendingNotes("dm:alice")).toThrow("disk full");
    vi.restoreAllMocks();
    expect(rows(dir)).toEqual([{ session_key: "dm:carol", position: 0, note: "already here" }]);
    expect(existsSync(legacy(dir))).toBe(true);
    // Retried on the next start, whole.
    const store = makeSessionStore(dir);
    expect(store.getPendingNotes("dm:alice")).toEqual(["a1", "a2"]);
    expect(store.getPendingNotes("dm:bob")).toEqual(["b1"]);
  });

  it("a pending notes file that will not parse is moved aside byte for byte, a fresh one started, and the marker names it", () => {
    const dir = freshDir();
    const corrupt = '{"version":1,"notes":{"dm:alice":["only copy of a replayed message"]'; // truncated
    writeFileSync(legacy(dir), corrupt);
    const store = makeSessionStore(dir);
    const told: string[] = [];
    store.onPendingNotesQuarantined = (aside) => told.push(aside);

    // Were the file read as empty, this write would replace every session's notes.
    store.setPendingNotes("telegram:-987", ["new"]);
    expect(store.getPendingNotes("telegram:-987")).toEqual(["new"]);
    const asides = asidesIn(dir);
    expect(asides).toHaveLength(1);
    expect(readFileSync(join(dir, asides[0]), "utf-8")).toBe(corrupt);
    expect(told).toEqual([join(dir, asides[0])]);
    // A fresh process (a restart before the owner was told) still reads the marker.
    expect(makeSessionStore(dir).quarantinedPendingNotes()).toEqual([join(dir, asides[0])]);
    store.clearQuarantinedPendingNotes([join(dir, asides[0])]);
    expect(existsSync(markerPath(dir))).toBe(false);
    expect(store.quarantinedPendingNotes()).toBeUndefined();
  });

  it("a file that is not valid UTF-8, has a row of the wrong shape, is empty, or is a directory is moved aside too", () => {
    const cases: Array<Buffer | "dir"> = [
      Buffer.concat([Buffer.from('{"version":1,"notes":{"dm:alice":["caf'), Buffer.from([0xff]), Buffer.from('"]}}')]),
      Buffer.from(JSON.stringify({ version: 1, notes: { "dm:alice": ["keep me"], "dm:bob": [42] } })),
      Buffer.from(""),
      "dir",
    ];
    for (const raw of cases) {
      const dir = freshDir();
      if (raw === "dir") {
        mkdirSync(legacy(dir));
        writeFileSync(join(legacy(dir), "inside"), "kept");
      } else {
        writeFileSync(legacy(dir), raw);
      }
      const store = makeSessionStore(dir);
      expect(store.getPendingNotes("dm:alice")).toEqual([]);
      const asides = asidesIn(dir);
      expect(asides).toHaveLength(1);
      if (raw === "dir") expect(readFileSync(join(dir, asides[0], "inside"), "utf-8")).toBe("kept");
      else expect(readFileSync(join(dir, asides[0])).equals(raw)).toBe(true);
    }
  });

  it("a file that cannot be moved aside throws, a write leaves it untouched, and no marker is left", () => {
    const dir = freshDir();
    writeFileSync(legacy(dir), "{not json");
    const store = makeSessionStore(dir);
    const restore = failPendingNotesMove();
    try {
      expect(() => store.getPendingNotes("dm:alice")).toThrow();
      expect(() => store.setPendingNotes("dm:alice", ["new"])).toThrow();
    } finally {
      restore();
    }
    expect(readFileSync(legacy(dir), "utf-8")).toBe("{not json");
    expect(asidesIn(dir)).toEqual([]);
    expect(store.quarantinedPendingNotes()).toBeUndefined();
  });

  it("a move that does not happen puts a marker that is already there back as it was", () => {
    const dir = freshDir();
    writeFileSync(legacy(dir), "{not json");
    writeFileSync(markerPath(dir), JSON.stringify({ asides: ["/x/_pending_notes.json.corrupt-1"] }));
    const store = makeSessionStore(dir);
    const restore = failPendingNotesMove();
    try {
      expect(() => store.getPendingNotes("dm:alice")).toThrow();
    } finally {
      restore();
    }
    expect(store.quarantinedPendingNotes()).toEqual(["/x/_pending_notes.json.corrupt-1"]);
  });

  it("a marker that will not read is never rewritten: the file is still moved aside, and the notice names it by pattern", () => {
    const dir = freshDir();
    writeFileSync(legacy(dir), "{not json");
    writeFileSync(markerPath(dir), "{ an earlier marker, damaged");
    const store = makeSessionStore(dir);
    expect(store.getPendingNotes("dm:alice")).toEqual([]);
    expect(asidesIn(dir)).toHaveLength(1);
    expect(readFileSync(markerPath(dir), "utf-8")).toBe("{ an earlier marker, damaged");
    expect(store.quarantinedPendingNotes()).toEqual([]);
    // A notice that named files does not clear it; the one by pattern does.
    store.clearQuarantinedPendingNotes([join(dir, asidesIn(dir)[0])]);
    expect(existsSync(markerPath(dir))).toBe(true);
    store.clearQuarantinedPendingNotes([]);
    expect(existsSync(markerPath(dir))).toBe(false);
  });

  it("a read-only store neither imports nor moves the old pending notes file, and creates no database", () => {
    const dir = freshDir();
    writeFileSync(legacy(dir), "{not json");
    const store = makeSessionStore(dir, { readOnly: true });
    expect(store.getPendingNotes("dm:alice")).toEqual([]);
    expect(() => store.setPendingNotes("dm:alice", ["x"])).toThrow("Read-only");
    expect(readFileSync(legacy(dir), "utf-8")).toBe("{not json");
    expect(asidesIn(dir)).toEqual([]);
    expect(existsSync(join(dir, "tomo.db"))).toBe(false);
  });
});

describe("outside the daemon (no maintenance)", () => {
  it("a store that finds the old file not yet imported refuses, and leaves the file for the daemon", () => {
    const dir = freshDir();
    const text = writeLegacy(dir, { "dm:alice": ["not yet imported"] });
    const cli = makeSessionStore(dir, { dbMaintenance: false });
    expect(() => cli.getPendingNotes("dm:alice")).toThrow(/has not been imported/);
    expect(() => cli.setPendingNotes("dm:alice", [])).toThrow(/has not been imported/);
    expect(readFileSync(legacy(dir), "utf8")).toBe(text);
    // The daemon's store imports it.
    expect(makeSessionStore(dir).getPendingNotes("dm:alice")).toEqual(["not yet imported"]);
    expect(makeSessionStore(dir, { dbMaintenance: false }).getPendingNotes("dm:alice")).toEqual(["not yet imported"]);
  });

});

describe("after an export", () => {
  it("an exported file that will not read is moved aside, and the table is kept (not taken as delivered)", () => {
    const dir = freshDir();
    const store = makeSessionStore(dir);
    store.setPendingNotes("dm:alice", ["still here"]);
    const db = openTomoDb(join(dir, "tomo.db"));
    db.run("INSERT INTO meta (key, value) VALUES ('legacy_pending_notes_exported', 'x')");
    db.close();
    writeFileSync(legacy(dir), "{truncated");
    expect(makeSessionStore(dir).getPendingNotes("dm:alice")).toEqual(["still here"]);
    expect(makeSessionStore(dir).getPendingNotes("dm:alice")).toEqual(["still here"]);
  });
});

describe("the rollback export (t-67: the mark commits before the file is written)", () => {
  const metaMark = (dir: string): string | undefined => {
    const db = openTomoDb(join(dir, "tomo.db"), { readOnly: true });
    try {
      return db.get<{ value: string }>("SELECT value FROM meta WHERE key = ?", EXPORTED_KEY)?.value;
    } finally {
      db.close();
    }
  };

  it("a COMMIT that fails leaves no file behind, so the next start does not import notes delivered since", () => {
    const dir = freshDir();
    makeSessionStore(dir).setPendingNotes("dm:alice", ["deliver once"]);
    const db = openTomoDb(join(dir, "tomo.db"));
    // A real COMMIT failure: a deferred foreign key the mark's insert breaks,
    // checked only at COMMIT.
    db.exec(`
      CREATE TABLE commit_guard (ref TEXT REFERENCES missing_parent (id) DEFERRABLE INITIALLY DEFERRED);
      CREATE TABLE missing_parent (id TEXT PRIMARY KEY);
      CREATE TRIGGER fail_commit AFTER INSERT ON meta BEGIN INSERT INTO commit_guard (ref) VALUES ('nope'); END;
    `);
    try {
      expect(() => exportPendingNotesToFile(db, legacy(dir), { mark: true })).toThrow(/FOREIGN KEY/i);
    } finally {
      db.exec("DROP TRIGGER fail_commit");
      db.close();
    }
    expect(existsSync(legacy(dir))).toBe(false);
    expect(metaMark(dir)).toBeUndefined();
    // The note is delivered; the next start must not bring it back.
    makeSessionStore(dir).setPendingNotes("dm:alice", []);
    expect(makeSessionStore(dir).getPendingNotes("dm:alice")).toEqual([]);
  });

  const setMark = (dir: string, value: string): void => {
    const db = openTomoDb(join(dir, "tomo.db"));
    try { db.run("INSERT INTO meta (key, value) VALUES (?, ?)", EXPORTED_KEY, value); } finally { db.close(); }
  };
  const exportWith = (dir: string, fail: () => void): void => {
    const db = openTomoDb(join(dir, "tomo.db"));
    try {
      fail();
      expect(() => exportPendingNotesToFile(db, legacy(dir), { mark: true })).toThrow();
    } finally {
      db.close();
      vi.restoreAllMocks();
    }
  };

  it("a staged file that fails to write takes the mark back: nothing at the legacy path, the table kept", () => {
    const dir = freshDir();
    makeSessionStore(dir).setPendingNotes("dm:alice", ["keep me"]);
    exportWith(dir, () => vi.spyOn(fsUtils, "writeJsonAtomicSync").mockImplementation(() => { throw new Error("ENOSPC"); }));
    expect(metaMark(dir)).toBeUndefined();
    expect(existsSync(legacy(dir))).toBe(false);
    expect(makeSessionStore(dir).getPendingNotes("dm:alice")).toEqual(["keep me"]);
  });

  it("a mark that fails to settle is taken back, and the staged file never reaches the legacy path", () => {
    const dir = freshDir();
    makeSessionStore(dir).setPendingNotes("dm:alice", ["keep me"]);
    const real = TomoDb.prototype.run;
    exportWith(dir, () => vi.spyOn(TomoDb.prototype, "run").mockImplementation(function (this: TomoDb, sql: string, ...params) {
      if (sql.startsWith("UPDATE meta")) throw new Error("SQLITE_IOERR");
      return real.call(this, sql, ...params);
    }));
    expect(metaMark(dir)).toBeUndefined();
    expect(existsSync(legacy(dir))).toBe(false);
    expect(existsSync(stagedExportPath(legacy(dir)))).toBe(false);
    expect(makeSessionStore(dir).getPendingNotes("dm:alice")).toEqual(["keep me"]);
  });

  it("a crash with the mark still \"writing\" (file at most staged) keeps the table and removes the staged file", () => {
    const dir = freshDir();
    makeSessionStore(dir).setPendingNotes("dm:alice", ["keep me"]);
    setMark(dir, `${EXPORT_WRITING_PREFIX}2026-11-28T00:00:00.000Z`);
    writeFileSync(stagedExportPath(legacy(dir)), JSON.stringify({ version: 1, notes: { "dm:alice": ["keep me"] } }));
    expect(makeSessionStore(dir).getPendingNotes("dm:alice")).toEqual(["keep me"]);
    expect(metaMark(dir)).toBeUndefined();
    expect(existsSync(stagedExportPath(legacy(dir)))).toBe(false);
    expect(existsSync(legacy(dir))).toBe(false);
  });

  it("a crash after the mark settled but before the rename: the next start imports the staged file", () => {
    const dir = freshDir();
    makeSessionStore(dir).setPendingNotes("dm:alice", ["stale"]);
    setMark(dir, "2026-11-28T00:00:00.000Z");
    writeFileSync(stagedExportPath(legacy(dir)), JSON.stringify({ version: 1, notes: { "dm:alice": ["a1"], "dm:bob": ["b1"] } }));
    const store = makeSessionStore(dir);
    expect(store.getPendingNotes("dm:alice")).toEqual(["a1"]);
    expect(store.getPendingNotes("dm:bob")).toEqual(["b1"]);
    expect(metaMark(dir)).toBeUndefined();
    expect(existsSync(stagedExportPath(legacy(dir)))).toBe(false);
    expect(filesLike(dir, "_pending_notes.json.migrated-")).toHaveLength(1);
  });

  it("an older Tomo that started while the export was still staged: its file is merged in, the staged notes kept", () => {
    const dir = freshDir();
    makeSessionStore(dir).setPendingNotes("dm:alice", ["never delivered"]);
    setMark(dir, "2026-11-28T00:00:00.000Z");
    writeFileSync(stagedExportPath(legacy(dir)), JSON.stringify({ version: 1, notes: { "dm:alice": ["never delivered"] } }));
    // The older Tomo saw no file, started empty and queued its own.
    writeLegacy(dir, { "dm:alice": ["from the older Tomo"], "dm:bob": ["b1"] });
    const store = makeSessionStore(dir);
    expect(store.getPendingNotes("dm:alice")).toEqual(["never delivered", "from the older Tomo"]);
    expect(store.getPendingNotes("dm:bob")).toEqual(["b1"]);
    expect(metaMark(dir)).toBeUndefined();
    expect(existsSync(stagedExportPath(legacy(dir)))).toBe(false);
    expect(makeSessionStore(dir).getPendingNotes("dm:alice")).toEqual(["never delivered", "from the older Tomo"]);
  });

  it.each([["with", true], ["without", false]])("an older Tomo's own file beside a \"writing\" mark (%s a staged file) is merged in", (_label, withStaged) => {
    const dir = freshDir();
    makeSessionStore(dir).setPendingNotes("dm:alice", ["never delivered"]);
    setMark(dir, `${EXPORT_WRITING_PREFIX}2026-11-28T00:00:00.000Z`);
    if (withStaged) writeFileSync(stagedExportPath(legacy(dir)), JSON.stringify({ version: 1, notes: { "dm:alice": ["never delivered"] } }));
    writeLegacy(dir, { "dm:alice": ["from the older Tomo"] });
    expect(makeSessionStore(dir).getPendingNotes("dm:alice")).toEqual(["never delivered", "from the older Tomo"]);
    expect(metaMark(dir)).toBeUndefined();
    expect(existsSync(stagedExportPath(legacy(dir)))).toBe(false);
  });

  it("an unreadable file beside a settled mark: the mark goes before the file is moved aside, so the table is never taken as delivered", () => {
    const dir = freshDir();
    makeSessionStore(dir).setPendingNotes("dm:alice", ["keep me"]);
    setMark(dir, "2026-11-28T00:00:00.000Z");
    writeFileSync(legacy(dir), "{truncated");
    const store = makeSessionStore(dir);
    // The move aside fails (a crash at that point leaves the same state).
    vi.spyOn(TranscriptFiles.prototype, "moveWithoutClobber").mockImplementation(() => { throw new Error("EIO"); });
    expect(() => store.getPendingNotes("dm:alice")).toThrow("EIO");
    vi.restoreAllMocks();
    expect(metaMark(dir)).toBeUndefined();
    rmSync(legacy(dir)); // say the move did land before the crash
    expect(makeSessionStore(dir).getPendingNotes("dm:alice")).toEqual(["keep me"]);
  });

  it("a settled mark that cannot be undone keeps the staged file, which the next start imports", () => {
    const dir = freshDir();
    makeSessionStore(dir).setPendingNotes("dm:alice", ["keep me"]);
    const db = openTomoDb(join(dir, "tomo.db"));
    mkdirSync(join(legacy(dir), "x"), { recursive: true }); // the rename fails
    const real = TomoDb.prototype.run;
    vi.spyOn(TomoDb.prototype, "run").mockImplementation(function (this: TomoDb, sql: string, ...params) {
      if (sql.startsWith("DELETE FROM meta") || (sql.startsWith("UPDATE meta") && String(params[0]).startsWith(EXPORT_WRITING_PREFIX))) throw new Error("SQLITE_IOERR");
      return real.call(this, sql, ...params);
    });
    try {
      expect(() => exportPendingNotesToFile(db, legacy(dir), { mark: true })).toThrow();
    } finally {
      db.close();
      vi.restoreAllMocks();
      rmSync(legacy(dir), { recursive: true });
    }
    expect(existsSync(stagedExportPath(legacy(dir)))).toBe(true);
    expect(makeSessionStore(dir).getPendingNotes("dm:alice")).toEqual(["keep me"]);
  });

  it("a rename that fails takes the mark back and removes the staged file", () => {
    const dir = freshDir();
    makeSessionStore(dir).setPendingNotes("dm:alice", ["keep me"]);
    const db = openTomoDb(join(dir, "tomo.db"));
    // Something already at the legacy path as a directory: the rename fails.
    mkdirSync(join(legacy(dir), "x"), { recursive: true });
    try {
      expect(() => exportPendingNotesToFile(db, legacy(dir), { mark: true })).toThrow();
    } finally {
      db.close();
      rmSync(legacy(dir), { recursive: true });
    }
    expect(metaMark(dir)).toBeUndefined();
    expect(existsSync(stagedExportPath(legacy(dir)))).toBe(false);
    expect(makeSessionStore(dir).getPendingNotes("dm:alice")).toEqual(["keep me"]);
  });

  it("a second export refuses while the first one's mark is settled (its file may have been delivered and deleted)", () => {
    const dir = freshDir();
    makeSessionStore(dir).setPendingNotes("dm:alice", ["deliver once"]);
    const db = openTomoDb(join(dir, "tomo.db"));
    try {
      expect(exportPendingNotesToFile(db, legacy(dir), { mark: true })).toBe(1);
      rmSync(legacy(dir)); // the older Tomo delivered it
      expect(() => exportPendingNotesToFile(db, legacy(dir), { mark: true })).toThrow(/already exported/);
    } finally {
      db.close();
    }
    expect(existsSync(legacy(dir))).toBe(false);
    expect(makeSessionStore(dir).getPendingNotes("dm:alice")).toEqual([]);
  });

  it("a landed export settles its mark, and a deleted file then means every note was delivered", () => {
    const dir = freshDir();
    makeSessionStore(dir).setPendingNotes("dm:alice", ["a1"]);
    const db = openTomoDb(join(dir, "tomo.db"));
    try {
      expect(exportPendingNotesToFile(db, legacy(dir), { mark: true })).toBe(1);
    } finally {
      db.close();
    }
    const mark = metaMark(dir);
    expect(mark).toBeDefined();
    expect(mark!.startsWith(EXPORT_WRITING_PREFIX)).toBe(false);
    expect(existsSync(stagedExportPath(legacy(dir)))).toBe(false);
    expect(parsePendingNotesFile(readFileSync(legacy(dir)))).toEqual({ "dm:alice": ["a1"] });
    rmSync(legacy(dir));
    expect(makeSessionStore(dir).getPendingNotes("dm:alice")).toEqual([]);
  });
});

describe("one row per note", () => {
  it("a write for one session never touches another's", () => {
    const dir = freshDir();
    const store = makeSessionStore(dir);
    store.setPendingNotes("dm:alice", ["a1"]);
    store.setPendingNotes("telegram:-9", ["g1", "g2"]);
    store.setPendingNotes("dm:alice", []);
    store.setPendingNotes("dm:alice", ["a2"]);
    expect(rows(dir)).toEqual([
      { session_key: "dm:alice", position: 0, note: "a2" },
      { session_key: "telegram:-9", position: 0, note: "g1" },
      { session_key: "telegram:-9", position: 1, note: "g2" },
    ]);
  });

  it("a write that fails half-way is rolled back: the session keeps its previous notes", () => {
    const dir = freshDir();
    const store = makeSessionStore(dir);
    store.setPendingNotes("dm:alice", ["old1", "old2"]);
    const real = TomoDb.prototype.run;
    let inserts = 0;
    vi.spyOn(TomoDb.prototype, "run").mockImplementation(function (this: TomoDb, sql: string, ...params) {
      if (sql.startsWith("INSERT INTO pending_notes") && ++inserts === 2) throw new Error("crash mid-write");
      return real.call(this, sql, ...params);
    });
    expect(() => store.setPendingNotes("dm:alice", ["new1", "new2", "new3"])).toThrow("crash mid-write");
    vi.restoreAllMocks();
    expect(makeSessionStore(dir).getPendingNotes("dm:alice")).toEqual(["old1", "old2"]);
  });

  it("the queue keeps a note in memory when the write fails, and writes it with the next one", () => {
    const dir = freshDir();
    const store = makeSessionStore(dir);
    const queue = new PendingNotesQueue(store);
    const real = TomoDb.prototype.run;
    const spy = vi.spyOn(TomoDb.prototype, "run").mockImplementation(function (this: TomoDb, sql: string, ...params) {
      if (sql.startsWith("INSERT INTO pending_notes")) throw new Error("busy");
      return real.call(this, sql, ...params);
    });
    expect(queue.queueNote("dm:alice", "first")).toBe(false);
    spy.mockRestore();
    expect(queue.queueNote("dm:alice", "second")).toBe(true);
    expect(makeSessionStore(dir).getPendingNotes("dm:alice")).toEqual(["first", "second"]);
  });
});

describe("moving some of one session's notes to another (a task that changes whom it answers to)", () => {
  const mine = (note: string) => note.startsWith("s1:");
  function queues(dir: string) {
    const store = makeSessionStore(dir);
    const queue = new PendingNotesQueue(store);
    for (const note of ["s1: asks", "s2: other task's", "s1: news"]) queue.queueNote("space:c1", note);
    queue.queueNote("dm:alice", "alice's own");
    return { store, queue };
  }

  it("takes the unread ones that match, in order, to the end of the other queue, with what is added on each side and the companion write: one commit", () => {
    const dir = freshDir();
    const { queue } = queues(dir);
    let also = 0;
    const moved = queue.moveNotesWith("space:c1", "dm:alice", mine, (note) => `${note} (owner's)`, (notes) => ({ from: [`left: ${notes.length}`], to: ["arrived"] }), () => { also += 1; });
    expect(moved).toEqual(["s1: asks", "s1: news"]);
    expect(also).toBe(1);
    const fresh = makeSessionStore(dir);
    expect(fresh.getPendingNotes("space:c1")).toEqual(["s2: other task's", "left: 2"]);
    expect(fresh.getPendingNotes("dm:alice")).toEqual(["alice's own", "s1: asks (owner's)", "s1: news (owner's)", "arrived"]);
    expect(queue.peekNotes("space:c1")).toEqual(["s2: other task's", "left: 2"]);
    expect(queue.moveNotesWith("dm:alice", "dm:alice", mine, (n) => n, () => ({ from: [], to: [] }), () => {})).toBeUndefined();
  });

  it("leaves with its turn a note a turn already took: read there, it does not come along", () => {
    const dir = freshDir();
    const { store, queue } = queues(dir);
    const prefix = queue.drain("space:c1");
    queue.queueNote("space:c1", "s1: later");
    expect(queue.moveNotesWith("space:c1", "dm:alice", mine, (n) => n, () => ({ from: [], to: [] }), () => {})).toEqual(["s1: later"]);
    expect(store.getPendingNotes("dm:alice")).toEqual(["alice's own", "s1: later"]);
    // The turn's batch is still the session's until it settles.
    expect(store.getPendingNotes("space:c1").length).toBe(3);
    queue.settle("space:c1", prefix);
    expect(store.getPendingNotes("space:c1")).toEqual([]);
  });

  it("moves nothing when the companion write throws: both queues are as they were, on disk and in memory", () => {
    const dir = freshDir();
    const { queue } = queues(dir);
    const moved = queue.moveNotesWith("space:c1", "dm:alice", mine, (n) => n, () => ({ from: ["left"], to: ["arrived"] }), () => { throw new Error("the record would not write"); });
    expect(moved).toBeUndefined();
    const fresh = makeSessionStore(dir);
    expect(fresh.getPendingNotes("space:c1")).toEqual(["s1: asks", "s2: other task's", "s1: news"]);
    expect(fresh.getPendingNotes("dm:alice")).toEqual(["alice's own"]);
    expect(queue.peekNotes("space:c1")).toEqual(["s1: asks", "s2: other task's", "s1: news"]);
    expect(queue.peekNotes("dm:alice")).toEqual(["alice's own"]);
  });
});

describe("re-keying a session", () => {
  function linked(dir: string) {
    const store = makeSessionStore(dir);
    store.setSdkSessionId("telegram:111", "session-old");
    store.append("telegram:111", { role: "user", content: "before", channel: "telegram", timestamp: Date.now() });
    return store;
  }

  it("moves the old key's notes after the new key's, in one transaction", () => {
    const dir = freshDir();
    const store = linked(dir);
    store.setPendingNotes("dm:alice", ["already queued for alice"]);
    store.setPendingNotes("telegram:111", ["from telegram 1", "from telegram 2"]);
    store.setPendingNotes("dm:bob", ["bob's"]);
    store.migrateSessionKey("telegram:111", "dm:alice");
    const fresh = makeSessionStore(dir);
    expect(fresh.getPendingNotes("telegram:111")).toEqual([]);
    expect(fresh.getPendingNotes("dm:alice")).toEqual(["already queued for alice", "from telegram 1", "from telegram 2"]);
    expect(fresh.getPendingNotes("dm:bob")).toEqual(["bob's"]);
  });

  it("a move that fails half-way leaves both keys' notes as they were", () => {
    const dir = freshDir();
    const store = linked(dir);
    store.setPendingNotes("dm:alice", ["alice's"]);
    store.setPendingNotes("telegram:111", ["t1", "t2"]);
    const real = TomoDb.prototype.run;
    let inserts = 0;
    vi.spyOn(TomoDb.prototype, "run").mockImplementation(function (this: TomoDb, sql: string, ...params) {
      // The third insert: alice's and t1 are already rewritten under dm:alice.
      if (sql.startsWith("INSERT INTO pending_notes") && ++inserts === 3) throw new Error("crash mid-move");
      return real.call(this, sql, ...params);
    });
    expect(() => store.migrateSessionKey("telegram:111", "dm:alice")).toThrow("crash mid-move");
    vi.restoreAllMocks();
    const fresh = makeSessionStore(dir);
    expect(fresh.getPendingNotes("dm:alice")).toEqual(["alice's"]);
    expect(fresh.getPendingNotes("telegram:111")).toEqual(["t1", "t2"]);
  });

  it("a re-key whose pending notes cannot be read or moved aside fails, so it is tried again", () => {
    const dir = freshDir();
    const store = linked(dir);
    writeFileSync(legacy(dir), "{not json");
    const restore = failPendingNotesMove();
    try {
      expect(() => store.migrateSessionKey("telegram:111", "dm:alice")).toThrow();
    } finally {
      restore();
    }
    const fresh = makeSessionStore(dir);
    expect(fresh.getEntry("telegram:111")?.sdkSessionId).toBe("session-old");
    expect(fresh.getEntry("dm:alice")).toBeUndefined();
    // Nothing moved: the old key's history is where it was.
    expect(fresh.get("telegram:111").messages.map((m) => m.content)).toEqual(["before"]);
  });

  it("is refused before anything moves when the database cannot be opened", () => {
    const dir = freshDir();
    const store = linked(dir);
    // A newer Tomo's database: refused, never read or written.
    const db = openTomoDb(join(dir, "tomo.db"), { migrations: [{ version: 99, up: () => {} }] });
    db.close();
    expect(() => store.migrateSessionKey("telegram:111", "dm:alice")).toThrow(/newer than this Tomo/);
    const fresh = makeSessionStore(dir);
    expect(fresh.getEntry("telegram:111")?.sdkSessionId).toBe("session-old");
    expect(fresh.getEntry("dm:alice")).toBeUndefined();
    expect(fresh.get("telegram:111").messages.map((m) => m.content)).toEqual(["before"]);
  });
});

describe("a damaged database", () => {
  it("is never moved or written: every call throws, the store says why, and the queue holds notes in memory", () => {
    for (const maintenance of [true, false]) {
      const dir = freshDir();
      writeFileSync(join(dir, "tomo.db"), "not a database ".repeat(300));
      const store = makeSessionStore(dir, { dbMaintenance: maintenance });
      expect(store.pendingNotesDbDamage()).toBeNull();
      store.preparePendingNotes(); // the daemon's start: logs, never throws
      expect(store.pendingNotesDbDamage()?.path).toBe(join(dir, "tomo.db"));
      expect(() => store.getPendingNotes("dm:alice")).toThrow(/tomo db repair/);
      const queue = new PendingNotesQueue(store);
      expect(queue.queueNote("dm:alice", "kept in memory")).toBe(false);
      expect(queue.peekNotes("dm:alice")).toEqual(["kept in memory"]);
      expect(readFileSync(join(dir, "tomo.db"), "utf8")).toBe("not a database ".repeat(300));
      expect(filesLike(dir, "tomo.db.corrupt-")).toEqual([]);
    }
  });
});
