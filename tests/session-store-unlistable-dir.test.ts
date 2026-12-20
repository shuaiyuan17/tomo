import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { join } from "node:path";
import { tmpdir } from "node:os";

/**
 * A sessions directory that exists and cannot be listed is not an empty one:
 * the legacy transcript migration must not settle a key, and the quarantined
 * ledger copies must not stop holding their stems, off a listing it never got.
 */

// Root-safe listing failure: the suite can run as root, where chmod fails no readdir.
const failList = vi.hoisted(() => ({ dir: null as string | null }));
vi.mock("node:fs", async (importOriginal) => {
  const orig = await importOriginal<typeof import("node:fs")>();
  return {
    ...orig,
    readdirSync: ((...args: Parameters<typeof orig.readdirSync>) => {
      if (failList.dir !== null && args[0] === failList.dir) {
        throw Object.assign(new Error(`EACCES: permission denied, scandir '${failList.dir}'`), { code: "EACCES" });
      }
      return orig.readdirSync(...args);
    }) as typeof orig.readdirSync,
  };
});
vi.mock("../src/logger.js", async () => (await import("./helpers/agent-mocks.js")).loggerModuleMock());

const { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } = await import("node:fs");
const { SessionStore } = await import("../src/sessions/store.js");
const { transcriptFileStem, legacyTranscriptFileStem } = await import("../src/sessions/transcript-names.js");

const TEST_ROOT = mkdtempSync(join(tmpdir(), "tomo-test-unlistable-dir-"));
afterAll(() => rmSync(TEST_ROOT, { recursive: true, force: true }));
let testDir: string;
let counter = 0;

const ALEX_DOT = "imessage:any;-;alex.smith@example.com";

function newStore() {
  return new SessionStore(testDir, 20, join(testDir, "sdk-sessions"), { lockTimeoutMs: { transcript: 50, ledger: 50 } });
}

function record(content: string, timestamp: number, seq: number): string {
  return JSON.stringify({ role: "user", content, channel: "imessage", timestamp, seq }) + "\n";
}

beforeEach(() => {
  testDir = join(TEST_ROOT, `case-${counter++}`);
  mkdirSync(testDir, { recursive: true });
});

afterEach(() => {
  failList.dir = null;
  vi.restoreAllMocks();
});

describe("a sessions directory that cannot be listed", () => {
  it("does not settle a legacy migration whose archives it cannot see, and carries them once it can", () => {
    const legacy = legacyTranscriptFileStem(ALEX_DOT);
    const stem = transcriptFileStem(ALEX_DOT);
    expect(stem).not.toBe(legacy);
    // Only an archive under the legacy name: no active legacy file to stat.
    const archive = `_archive_${legacy}_2026-01.jsonl`;
    writeFileSync(join(testDir, archive), record("january", Date.parse("2026-01-10T00:00:00Z"), 1));
    const store = newStore();

    failList.dir = testDir;
    store.get(ALEX_DOT);
    expect(store.migrationStatus().deferred).toEqual([ALEX_DOT]);
    failList.dir = null;
    expect(existsSync(join(testDir, archive))).toBe(true);

    // The retry, past its throttle, finds and carries the archive.
    const now = Date.now();
    vi.spyOn(Date, "now").mockReturnValue(now + 61_000);
    store.get(ALEX_DOT);
    expect(store.migrationStatus().deferred).toEqual([]);
    expect(existsSync(join(testDir, archive))).toBe(false);
    expect(readdirSync(testDir)).toContain(`_archive_${stem}_2026-01.jsonl`);
  });

  it("refuses an append whose seq would restart under archives it cannot see", () => {
    // Rotation moved every record out: the next seq continues from the archive.
    writeFileSync(join(testDir, "dm_alice.jsonl"), "");
    writeFileSync(join(testDir, "_archive_dm_alice_2026-01.jsonl"), record("archived", Date.parse("2026-01-10T00:00:00Z"), 5));
    const store = newStore();

    failList.dir = testDir;
    expect(() => store.append("dm:alice", { role: "user", content: "new", channel: "imessage", timestamp: Date.now() })).toThrow(/EACCES/);
    failList.dir = null;
    expect(readFileSync(join(testDir, "dm_alice.jsonl"), "utf-8")).toBe("");

    store.append("dm:alice", { role: "user", content: "new", channel: "imessage", timestamp: Date.now() });
    expect(JSON.parse(readFileSync(join(testDir, "dm_alice.jsonl"), "utf-8")).seq).toBe(6);
  });

  it("keeps a stem held by a quarantined ledger copy it cannot list", () => {
    writeFileSync(join(testDir, "_legacy_stems.json"), JSON.stringify({ version: 1, stems: { dm_a_b: "not-an-array" } }));
    writeFileSync(join(testDir, "dm_a_b.jsonl"), record("possibly shared", Date.parse("2026-02-01T00:00:00Z"), 1));
    newStore().get("dm:a:b");
    expect(readdirSync(testDir).filter((n) => n.startsWith("_legacy_stems.json.corrupt-"))).toHaveLength(1);
    expect(JSON.parse(readFileSync(join(testDir, "_legacy_stems.json"), "utf-8")).stems).toEqual({});

    // A second process, whose listing fails, must not read the healed ledger as clean.
    const b = newStore();
    failList.dir = testDir;
    b.get("dm:a:b");
    failList.dir = null;
    expect(b.migrationStatus().deferred).toEqual(["dm:a:b"]);
  });
});
