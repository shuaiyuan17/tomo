import { afterAll, describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import type { SessionMessage } from "../src/sessions/types.js";

/**
 * Transcript filenames must be injective in the session key.
 *
 * The old mapping replaced every character outside `[A-Za-z0-9_-]` with `_`,
 * which is many-to-one: `imessage:any;-;alex.smith@example.com` and
 * `imessage:any;-;alex_smith@example.com` are two different people whose
 * transcripts, rotation archives, searches and rotations all landed in the
 * same files. This file pins the encoding, the reproduction, and the lazy
 * migration that carries an existing legacy file over to its new name — or
 * deliberately refuses to, when the file could belong to more than one key.
 */
vi.mock("../src/logger.js", async () => (await import("./helpers/agent-mocks.js")).loggerModuleMock());

const { log } = await import("../src/logger.js");
const { SessionStore, transcriptFileStem, legacyTranscriptFileStem } = await import("../src/sessions/store.js");
const { holdFileLockAsLiveOwner } = await import("./helpers/lock-fixtures.js");

const warn = log.warn as unknown as ReturnType<typeof vi.fn>;
const info = log.info as unknown as ReturnType<typeof vi.fn>;
const debug = log.debug as unknown as ReturnType<typeof vi.fn>;

const TEST_ROOT = mkdtempSync(join(tmpdir(), "tomo-test-key-collisions-"));
// The root is unique to this run, so nothing else will clean it up.
afterAll(() => rmSync(TEST_ROOT, { recursive: true, force: true }));
let testDir: string;
let counter = 0;

const ALEX_DOT = "imessage:any;-;alex.smith@example.com";
const ALEX_UNDERSCORE = "imessage:any;-;alex_smith@example.com";

/**
 * The transcript and ledger lock waits are shortened from their 1-2 s
 * defaults: the tests that hold one on purpose only need the refusal.
 */
const LOCK_TIMEOUTS = { transcript: 50, ledger: 50 };

function newStore(dir = testDir, opts: { rotateBytes?: number } = {}) {
  return new SessionStore(dir, 20, join(dir, "sdk-sessions"), { ...opts, lockTimeoutMs: LOCK_TIMEOUTS });
}

function msg(content: string, timestamp = Date.now()): SessionMessage {
  return { role: "user", content, channel: "imessage", timestamp };
}

function warningsMatching(needle: string): unknown[][] {
  return warn.mock.calls.filter((call) => String(call[1] ?? "").includes(needle));
}

function debugMatching(needle: string): unknown[][] {
  return debug.mock.calls.filter((call) => String(call[1] ?? "").includes(needle));
}

/** One JSONL line, with an explicit seq when the test is about seq. */
function record(content: string, timestamp: number, seq?: number): string {
  return JSON.stringify({ ...msg(content, timestamp), ...(seq === undefined ? {} : { seq }) }) + "\n";
}

/** Another LIVE process inside the transcript critical section. */
function holdTranscriptLockIn(dir: string): string {
  return holdFileLockAsLiveOwner(join(dir, "_transcripts.lock"));
}

/** Did the store log that it moved a transcript to its collision-free name? */
function loggedCollisionFreeMove(): boolean {
  return info.mock.calls.some((c) => String(c[1] ?? "").includes("collision-free name"));
}

/** `.ambiguous-` files in the test directory. */
function quarantinedFiles(): string[] {
  return readdirSync(testDir).filter((n) => /\.ambiguous-\d{8}-\d{6}(?:-\d+)?\.jsonl$/.test(n)).sort();
}

/** `.legacy-` sidecars in the test directory. */
function sidecarFiles(): string[] {
  return readdirSync(testDir).filter((n) => /\.legacy-\d{8}-\d{6}(?:-\d+)?\.jsonl$/.test(n)).sort();
}

const LEDGER = () => join(testDir, "_legacy_stems.json");
const REGISTRY = () => join(testDir, "_sessions.json");

/** The legacy-stem ownership ledger as it is on disk. */
function readLedger(): { version: number; stems: Record<string, string[]> } {
  return JSON.parse(readFileSync(LEDGER(), "utf-8")) as { version: number; stems: Record<string, string[]> };
}

/** `_legacy_stems.json.corrupt-` copies (rows or bytes moved aside). */
function ledgerCorruptFiles(): string[] {
  return readdirSync(testDir).filter((n) => n.startsWith("_legacy_stems.json.corrupt-")).sort();
}

/** A legacy-named transcript that ALEX_DOT and ALEX_UNDERSCORE both map to. */
function seedSharedLegacyFile(): string {
  const legacyPath = join(testDir, `${legacyTranscriptFileStem(ALEX_DOT)}.jsonl`);
  writeFileSync(legacyPath, JSON.stringify(msg("mixed history")) + "\n");
  return legacyPath;
}

beforeEach(() => {
  testDir = join(TEST_ROOT, `case-${counter++}`);
  mkdirSync(testDir, { recursive: true });
  warn.mockClear();
  info.mockClear();
  debug.mockClear();
});

afterEach(() => {
  rmSync(TEST_ROOT, { recursive: true, force: true });
});

describe("transcriptFileStem", () => {
  it("leaves every key Tomo builds for itself on exactly the filename it already uses", () => {
    // `dmSessionKeyForIdentity` lowercases, chat ids are numeric, and the
    // harness keys are literals — so nothing the product constructs moves.
    for (const key of [
      "dm:shuai", "dm:alice", "telegram:123", "telegram:-100123", "heartbeat",
      "cron:nightly-sweep", "imessage:15551234567",
    ]) {
      expect(transcriptFileStem(key), key).toBe(legacyTranscriptFileStem(key));
    }
    expect(transcriptFileStem("dm:shuai")).toBe("dm_shuai");
    expect(transcriptFileStem("dm:alice")).toBe("dm_alice");
    expect(transcriptFileStem("telegram:-100123")).toBe("telegram_-100123");
    expect(transcriptFileStem("heartbeat")).toBe("heartbeat");
  });

  it("is injective, even case-folded, over a corpus of realistic and awkward keys", () => {
    // Pairs that share one legacy name (up to case: APFS and NTFS fold it), so
    // their transcripts used to land in the same files.
    const legacyPartners: Array<[string, string]> = [
      [ALEX_DOT, ALEX_UNDERSCORE],
      // `+`/`@` in an iMessage handle would otherwise alias `:`.
      ["imessage:+15551234567", "imessage::15551234567"],
      // `_` is indistinguishable from an encoded `:`.
      ["dm:a_b", "dm:a:b"],
      // Case only: one file on a case-insensitive filesystem.
      ["imessage:AbC", "imessage:abc"],
    ];
    for (const [a, b] of legacyPartners) {
      expect(legacyTranscriptFileStem(a).toLowerCase(), `${a} / ${b}`)
        .toBe(legacyTranscriptFileStem(b).toLowerCase());
    }
    // These MUST leave the legacy name (they do move on first touch; that is
    // what the lazy migration is for): `+`/`@` handles, keys with `_`, and any
    // key carrying an uppercase letter. The suffix is lowercase hex, so the
    // discriminator survives a case-folding filesystem intact.
    for (const key of [
      "imessage:+15551234567", ALEX_DOT, ALEX_UNDERSCORE, "imessage:any;-;a@b.co",
      "dm:a_b", "telegram:1_23", "telegram:-100123_",
      "imessage:AbC", "dm:Alice-2", "telegram:A1",
    ]) {
      expect(transcriptFileStem(key), key).not.toBe(legacyTranscriptFileStem(key));
      expect(transcriptFileStem(key), key).toMatch(/\.[0-9a-f]{12}$/);
    }
    // …while their partners drawn from `[a-z0-9:-]` keep it.
    for (const key of ["imessage::15551234567", "dm:a:b", "imessage:abc"]) {
      expect(transcriptFileStem(key), key).toBe(legacyTranscriptFileStem(key));
    }

    const keys = [
      "dm:alice", "dm:bob", "dm:a_b", "dm:a:b", "dm:a.b", "dm:a-b",
      "telegram:123", "telegram:-100123", "telegram:-100123_", "telegram:1_23",
      "imessage:+15551234567", "imessage::15551234567",
      ALEX_DOT, ALEX_UNDERSCORE,
      "imessage:chat123;+;abc", "imessage:any;-;a@b.co", "imessage:any_-_a_b_co",
      "imessage:AbC", "imessage:abc", "dm:Alice-2", "telegram:A1",
      "dm:ünïcode", "dm:имя", "dm:emoji-🐈", "dm:", "", "dm:a/b", "dm:a\\b", "dm:a b",
    ];
    // Keyed case-folded: two stems that differ only in case are one file on
    // the machines Tomo runs on, so they count as a collision here.
    const stems = new Map<string, string>();
    for (const key of keys) {
      const stem = transcriptFileStem(key);
      const folded = stem.toLowerCase();
      expect(stems.has(folded), `${key} collides with ${stems.get(folded)}`).toBe(false);
      stems.set(folded, key);
      // A stem must never be usable as a path traversal or a directory hop.
      expect(stem).not.toMatch(/[/\\]/);
    }
    // The two families are disjoint by construction: suffixed stems carry a
    // `.`, legacy-shaped ones can never contain one.
    for (const key of keys) {
      const stem = transcriptFileStem(key);
      expect(stem.includes("."), key).toBe(stem !== legacyTranscriptFileStem(key));
    }
  });

  it("is stable across calls and across stores for Unicode and emoji keys", () => {
    // A stem that drifted between calls, or between daemon runs, would leave
    // every existing transcript of the key unreachable. Pinned, because a
    // changed derivation is the same loss: nothing migrates suffixed stems.
    const pinned: Array<[string, string]> = [
      ["dm:ünïcode", "dm__n_code.51993b8f8a99"],
      ["dm:emoji-🐈", "dm_emoji-__.9e5aa115597d"],
      [ALEX_DOT, "imessage_any_-_alex_smith_example_com.a47bab332bcb"],
    ];
    const writer = newStore();
    for (const [key, stem] of pinned) {
      expect(transcriptFileStem(key), key).toBe(stem);
      writer.append(key, msg(`hello from ${key}`));
      expect(existsSync(join(testDir, `${stem}.jsonl`)), key).toBe(true);
    }
    const reader = newStore();
    for (const [key] of pinned) {
      expect(reader.get(key).messages.map((m) => m.content), key).toEqual([`hello from ${key}`]);
      expect(reader.searchTranscript(key, { query: "hello" }), key).toHaveLength(1);
    }
  });
});

describe("transcript isolation between colliding keys", () => {
  it("does not leak one key's messages into another key that shared its legacy name", () => {
    const store = newStore();
    store.append(ALEX_DOT, msg("secret from the dotted address"));

    const other = store.get(ALEX_UNDERSCORE);
    expect(other.messages).toEqual([]);
    expect(store.searchTranscript(ALEX_UNDERSCORE, {})).toEqual([]);
    expect(store.searchTranscript(ALEX_UNDERSCORE, { query: "secret" })).toEqual([]);

    // …and the dotted address still sees its own history.
    expect(store.get(ALEX_DOT).messages).toHaveLength(1);
    expect(store.searchTranscript(ALEX_DOT, { query: "secret" })).toHaveLength(1);
  });

  it("keeps rotation archives separate too", () => {
    const store = newStore();
    const dotStem = transcriptFileStem(ALEX_DOT);
    const underscoreStem = transcriptFileStem(ALEX_UNDERSCORE);
    writeFileSync(
      join(testDir, `_archive_${dotStem}_2020-01.jsonl`),
      JSON.stringify(msg("archived for the dotted address", Date.parse("2020-01-05T00:00:00Z"))) + "\n",
    );

    expect(store.searchTranscript(ALEX_UNDERSCORE, {})).toEqual([]);
    expect(store.searchTranscript(ALEX_DOT, {})).toHaveLength(1);
    expect(underscoreStem).not.toBe(dotStem);
  });
});

describe("lazy migration of legacy transcript files", () => {
  /** Seed a legacy-named active transcript plus two monthly archives. */
  function seedLegacy(key: string): { legacy: string; stem: string } {
    const legacy = legacyTranscriptFileStem(key);
    writeFileSync(
      join(testDir, `${legacy}.jsonl`),
      JSON.stringify(msg("recent", Date.parse("2026-03-01T00:00:00Z"))) + "\n",
    );
    writeFileSync(
      join(testDir, `_archive_${legacy}_2026-01.jsonl`),
      JSON.stringify(msg("january", Date.parse("2026-01-02T00:00:00Z"))) + "\n",
    );
    writeFileSync(
      join(testDir, `_archive_${legacy}_2026-02.jsonl`),
      JSON.stringify(msg("february", Date.parse("2026-02-02T00:00:00Z"))) + "\n",
    );
    return { legacy, stem: transcriptFileStem(key) };
  }

  it("renames the active file and every archive when the key is the only owner", () => {
    const first = newStore();
    first.setSdkSessionId(ALEX_DOT, "sdk-1"); // the registry knows only this key
    const { legacy, stem } = seedLegacy(ALEX_DOT);

    const session = first.get(ALEX_DOT);

    expect(existsSync(join(testDir, `${legacy}.jsonl`))).toBe(false);
    expect(existsSync(join(testDir, `${stem}.jsonl`))).toBe(true);
    expect(existsSync(join(testDir, `_archive_${legacy}_2026-01.jsonl`))).toBe(false);
    expect(existsSync(join(testDir, `_archive_${stem}_2026-01.jsonl`))).toBe(true);
    expect(existsSync(join(testDir, `_archive_${stem}_2026-02.jsonl`))).toBe(true);

    // History, createdAt and search all still cover the migrated files.
    expect(session.messages.map((m) => m.content)).toEqual(["recent"]);
    expect(session.createdAt).toBe(Date.parse("2026-01-02T00:00:00Z"));
    expect(first.searchTranscript(ALEX_DOT, {}).map((m) => m.content))
      .toEqual(["january", "february", "recent"]);
    expect(loggedCollisionFreeMove()).toBe(true);
  });

  it("is a no-op for a second store over the already-migrated directory", () => {
    const first = newStore();
    first.setSdkSessionId(ALEX_DOT, "sdk-1");
    const { legacy, stem } = seedLegacy(ALEX_DOT);
    first.get(ALEX_DOT);

    info.mockClear();
    const second = newStore();
    expect(second.get(ALEX_DOT).messages.map((m) => m.content)).toEqual(["recent"]);
    expect(existsSync(join(testDir, `${legacy}.jsonl`))).toBe(false);
    expect(existsSync(join(testDir, `${stem}.jsonl`))).toBe(true);
    expect(loggedCollisionFreeMove()).toBe(false);
  });

  it("does nothing for a key with no legacy files", () => {
    const store = newStore();
    store.append(ALEX_DOT, msg("hello"));
    expect(existsSync(join(testDir, `${legacyTranscriptFileStem(ALEX_DOT)}.jsonl`))).toBe(false);
    expect(existsSync(join(testDir, `${transcriptFileStem(ALEX_DOT)}.jsonl`))).toBe(true);
    expect(warningsMatching("filename collision")).toHaveLength(0);
  });

  it("leaves the legacy file alone, warns once, and starts both keys fresh when ownership is ambiguous", () => {
    const store = newStore();
    // Both colliding keys are known to the registry before either is touched.
    store.setSdkSessionId(ALEX_DOT, "sdk-dot");
    store.setSdkSessionId(ALEX_UNDERSCORE, "sdk-underscore");
    const legacy = legacyTranscriptFileStem(ALEX_DOT);
    const legacyPath = join(testDir, `${legacy}.jsonl`);
    writeFileSync(legacyPath, JSON.stringify(msg("mixed history")) + "\n");

    expect(store.get(ALEX_DOT).messages).toEqual([]);
    expect(store.get(ALEX_UNDERSCORE).messages).toEqual([]);
    expect(store.searchTranscript(ALEX_DOT, {})).toEqual([]);
    expect(store.searchTranscript(ALEX_UNDERSCORE, {})).toEqual([]);

    // The only record of the mixed history is untouched.
    expect(existsSync(legacyPath)).toBe(true);
    expect(readFileSync(legacyPath, "utf-8")).toContain("mixed history");

    // One warning naming both keys, not one per touch.
    const collisions = warningsMatching("filename collision");
    expect(collisions).toHaveLength(1);
    expect((collisions[0][0] as { keys: string[] }).keys.sort())
      .toEqual([ALEX_DOT, ALEX_UNDERSCORE].sort());

    // Appends go to two distinct new files.
    store.append(ALEX_DOT, msg("from the dot"));
    store.append(ALEX_UNDERSCORE, msg("from the underscore"));
    const dotFile = join(testDir, `${transcriptFileStem(ALEX_DOT)}.jsonl`);
    const underscoreFile = join(testDir, `${transcriptFileStem(ALEX_UNDERSCORE)}.jsonl`);
    expect(dotFile).not.toBe(underscoreFile);
    expect(readFileSync(dotFile, "utf-8")).toContain("from the dot");
    expect(readFileSync(dotFile, "utf-8")).not.toContain("from the underscore");
    expect(readFileSync(underscoreFile, "utf-8")).toContain("from the underscore");
    // Nothing was appended to (or removed from) the legacy file.
    expect(readFileSync(legacyPath, "utf-8").trimEnd().split("\n")).toHaveLength(1);
  });

  it("corrects a link stored before the first turn in place, keeping the entry's title", () => {
    const store = newStore();
    const key = "telegram:-100group";
    store.setChatTitle(key, "Team");
    // Stored before the first turn (an id chosen for the new conversation)...
    store.setSdkSessionId(key, "planned-id");
    expect(store.listActiveEntries().find((e) => e.channelKey === key)).toMatchObject({ sdkSessionId: "planned-id", chatTitle: "Team" });
    // ...and the SDK ran it under another: same entry, same title.
    store.setSdkSessionId(key, "sdk-real", "planned-id");
    const entries = store.listActiveEntries().filter((e) => e.channelKey === key);
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ sdkSessionId: "sdk-real", chatTitle: "Team" });
    // `replaces` naming another id than the entry holds: an ordinary relink (a new entry).
    store.setSdkSessionId(key, "sdk-other", "not-the-current-id");
    expect(store.getSdkSessionId(key)).toBe("sdk-other");
  });

  it("treats a `migratedFrom` key as an owner of the legacy name", () => {
    const store = newStore();
    // `dm:alex` was unified out of the dotted address; the underscore address
    // is a different person whose legacy file may hold the dotted history.
    store.setSdkSessionId(ALEX_DOT, "sdk-1");
    store.migrateSessionKey(ALEX_DOT, "dm:alex");
    const legacyPath = join(testDir, `${legacyTranscriptFileStem(ALEX_UNDERSCORE)}.jsonl`);
    writeFileSync(legacyPath, JSON.stringify(msg("mixed history")) + "\n");

    expect(store.get(ALEX_UNDERSCORE).messages).toEqual([]);
    expect(existsSync(legacyPath)).toBe(true);
    expect(warningsMatching("filename collision")).toHaveLength(1);
  });
});

describe("migrateSessionKey with the new naming", () => {
  it("carries a legacy-named transcript and its archives to a dm: key", () => {
    const store = newStore();
    store.setSdkSessionId(ALEX_DOT, "sdk-1");
    const legacy = legacyTranscriptFileStem(ALEX_DOT);
    writeFileSync(
      join(testDir, `${legacy}.jsonl`),
      JSON.stringify(msg("recent", Date.parse("2026-03-01T00:00:00Z"))) + "\n",
    );
    writeFileSync(
      join(testDir, `_archive_${legacy}_2026-01.jsonl`),
      JSON.stringify(msg("january", Date.parse("2026-01-02T00:00:00Z"))) + "\n",
    );

    store.migrateSessionKey(ALEX_DOT, "dm:alex");

    expect(existsSync(join(testDir, `${legacy}.jsonl`))).toBe(false);
    expect(existsSync(join(testDir, `${transcriptFileStem(ALEX_DOT)}.jsonl`))).toBe(false);
    expect(existsSync(join(testDir, "dm_alex.jsonl"))).toBe(true);
    expect(existsSync(join(testDir, "_archive_dm_alex_2026-01.jsonl"))).toBe(true);

    const session = store.get("dm:alex");
    expect(session.messages.map((m) => m.content)).toEqual(["recent"]);
    expect(session.createdAt).toBe(Date.parse("2026-01-02T00:00:00Z"));
    expect(store.searchTranscript("dm:alex", {}).map((m) => m.content)).toEqual(["january", "recent"]);
  });

  it("carries an already-migrated (suffixed) transcript across too", () => {
    const store = newStore();
    store.append(ALEX_DOT, msg("hello"));
    store.setSdkSessionId(ALEX_DOT, "sdk-1");

    store.migrateSessionKey(ALEX_DOT, "dm:alex");

    expect(existsSync(join(testDir, `${transcriptFileStem(ALEX_DOT)}.jsonl`))).toBe(false);
    expect(store.get("dm:alex").messages.map((m) => m.content)).toEqual(["hello"]);
  });
});

describe("injectivity on a case-insensitive filesystem", () => {
  // APFS and NTFS both default to case-insensitive, so `imessage_AbC` and
  // `imessage_abc` are ONE file on the machines Tomo runs on. The stems are
  // pinned case-folded in the transcriptFileStem corpus, so the property holds
  // on case-sensitive CI too; this checks the files a store actually writes.
  const UPPER = "imessage:AbC";
  const LOWER = "imessage:abc";

  it("writes two case-only-different keys to two filenames that stay distinct when folded", () => {
    const store = newStore();
    store.append(UPPER, msg("from the uppercase handle"));
    store.append(LOWER, msg("from the lowercase handle"));

    const folded = readdirSync(testDir).filter((n) => n.endsWith(".jsonl")).map((n) => n.toLowerCase());
    expect(new Set(folded).size).toBe(2);

    expect(store.get(UPPER).messages.map((m) => m.content)).toEqual(["from the uppercase handle"]);
    expect(store.get(LOWER).messages.map((m) => m.content)).toEqual(["from the lowercase handle"]);
  });
});

describe("persisted legacy-stem ownership (_legacy_stems.json)", () => {
  /** Force every registry entry's TTL into the past so the next store's
   *  constructor sweeps it (`cleanupExpiredLocked`). */
  function ageOutEveryEntry(): void {
    const data = JSON.parse(readFileSync(REGISTRY(), "utf-8")) as { sessions: Record<string, unknown>[] };
    for (const entry of data.sessions) {
      entry.unlinkedAt = 1;
      entry.expiresAt = 2;
    }
    writeFileSync(REGISTRY(), JSON.stringify(data));
  }

  it("still refuses a shared legacy file after the partner key aged out of the registry", () => {
    // THE REVIEWER'S REPRODUCTION. `cleanupExpiredLocked` deletes the registry
    // entry 30 days after unlink while the transcript file stays, so inferring
    // ownership from the live registry answers "only this key" for a file that
    // holds two people's messages.
    const first = newStore();
    first.setSdkSessionId(ALEX_UNDERSCORE, "sdk-underscore");
    first.clearSdkSessionId(ALEX_UNDERSCORE);
    ageOutEveryEntry();

    const legacyPath = seedSharedLegacyFile();
    const second = newStore(); // constructor sweeps the expired entry
    expect((JSON.parse(readFileSync(REGISTRY(), "utf-8")) as { sessions: unknown[] }).sessions).toEqual([]);
    // The sweep recorded the aged-out key under its legacy stem before dropping the entry.
    const ledger = readLedger();
    expect(ledger.version).toBe(1);
    expect(ledger.stems[legacyTranscriptFileStem(ALEX_UNDERSCORE)]).toEqual([ALEX_UNDERSCORE]);

    warn.mockClear();
    expect(second.get(ALEX_DOT).messages).toEqual([]);
    expect(second.searchTranscript(ALEX_DOT, {})).toEqual([]);

    // The only record of the mixed history is still there, untouched.
    expect(existsSync(legacyPath)).toBe(true);
    expect(readFileSync(legacyPath, "utf-8")).toContain("mixed history");

    const collisions = warningsMatching("filename collision");
    expect(collisions).toHaveLength(1);
    expect((collisions[0][0] as { keys: string[] }).keys).toContain(ALEX_UNDERSCORE);
  });

  it("still refuses after the partner key was re-keyed without a migratedFrom breadcrumb", () => {
    // `migrateSessionKeyLocked` only records `migratedFrom` for a non-DM→DM
    // unification, so a raw→raw re-key leaves the registry with no trace of
    // the old key at all.
    const first = newStore();
    first.setSdkSessionId(ALEX_DOT, "sdk-dot");
    first.migrateSessionKey(ALEX_DOT, "telegram:555");
    expect(readFileSync(REGISTRY(), "utf-8")).not.toContain(ALEX_DOT);
    expect(
      readLedger().stems[legacyTranscriptFileStem(ALEX_DOT)],
    ).toEqual([ALEX_DOT]);

    const legacyPath = seedSharedLegacyFile();
    const second = newStore();
    warn.mockClear();
    expect(second.get(ALEX_UNDERSCORE).messages).toEqual([]);
    expect(existsSync(legacyPath)).toBe(true);
    const collisions = warningsMatching("filename collision");
    expect(collisions).toHaveLength(1);
    expect((collisions[0][0] as { keys: string[] }).keys).toContain(ALEX_DOT);
  });

  it("records a metadata-only stub before removing it outright", () => {
    const store = newStore();
    store.setChatTitle(ALEX_UNDERSCORE, "Alex"); // creates a stub with no sdkSessionId
    store.clearSdkSessionId(ALEX_UNDERSCORE); // stubs are deleted, not TTL'd
    expect(readFileSync(REGISTRY(), "utf-8")).not.toContain(ALEX_UNDERSCORE);

    const legacyPath = seedSharedLegacyFile();
    const second = newStore();
    warn.mockClear();
    expect(second.get(ALEX_DOT).messages).toEqual([]);
    expect(existsSync(legacyPath)).toBe(true);
    expect(warningsMatching("filename collision")).toHaveLength(1);
  });

  it("refuses while the registry itself is unreadable", () => {
    writeFileSync(REGISTRY(), "{not json either");
    const store = newStore();
    const legacyPath = seedSharedLegacyFile();

    expect(store.get(ALEX_DOT).messages).toEqual([]);
    expect(existsSync(legacyPath)).toBe(true);
    expect(readFileSync(legacyPath, "utf-8")).toContain("mixed history");
    expect(warningsMatching("an ownership source could not be read").length).toBe(1);
    expect(store.migrationStatus().settled).toBe(false);
  });

  it("moves an unreadable ROW aside and keeps writing the rest of the ledger", () => {
    writeFileSync(LEDGER(), '{"version":1,"stems":{"dm_a":"not-an-array"}}');
    const store = newStore();
    // A forgetting path has to record an owner. The bad row cannot be rewritten
    // (it may be the only record of an owner) so it is moved aside verbatim and
    // the good rows — here, the one being added — are written beside it.
    store.setChatTitle(ALEX_UNDERSCORE, "Alex");
    store.clearSdkSessionId(ALEX_UNDERSCORE);

    const quarantined = ledgerCorruptFiles();
    expect(quarantined).toHaveLength(1);
    expect(readFileSync(join(testDir, quarantined[0]), "utf-8")).toContain("not-an-array");
    expect(warningsMatching("Moved unreadable rows out of")).toHaveLength(1);

    const ledger = readLedger();
    expect(ledger.stems[legacyTranscriptFileStem(ALEX_UNDERSCORE)]).toEqual([ALEX_UNDERSCORE]);
    expect(ledger.stems.dm_a).toBeUndefined();
  });

  it("keeps a metadata-only stub when its legacy stem ownership cannot be recorded", () => {
    // The ledger's own lock directory, held by a live owner: the write cannot
    // land, so the entry that is the ONLY record of this key must not be dropped.
    const store = newStore();
    store.setChatTitle(ALEX_UNDERSCORE, "Alex");
    const lockDir = holdFileLockAsLiveOwner(join(testDir, "_legacy_stems.json.lock"));

    store.clearSdkSessionId(ALEX_UNDERSCORE);
    expect(readFileSync(REGISTRY(), "utf-8")).toContain(ALEX_UNDERSCORE);
    expect(warningsMatching("Keeping the metadata-only session entry")).toHaveLength(1);

    rmSync(lockDir, { recursive: true, force: true });
    store.clearSdkSessionId(ALEX_UNDERSCORE);
    expect(readFileSync(REGISTRY(), "utf-8")).not.toContain(ALEX_UNDERSCORE);
  });

  it("writes a collision seen only in this process's session cache straight to the ledger", () => {
    // Neither key is in the registry: the underscore address was touched in
    // memory only. Without persisting it here, the next daemon start sees a
    // single-owner file and adopts it.
    const store = newStore();
    store.get(ALEX_UNDERSCORE);
    const legacyPath = seedSharedLegacyFile();

    expect(store.get(ALEX_DOT).messages).toEqual([]);
    expect(existsSync(legacyPath)).toBe(true);
    const stems = readLedger().stems;
    expect(stems[legacyTranscriptFileStem(ALEX_DOT)].sort()).toEqual([ALEX_DOT, ALEX_UNDERSCORE].sort());

    // And a fresh store with an empty registry still refuses.
    warn.mockClear();
    const second = newStore();
    expect(second.get(ALEX_DOT).messages).toEqual([]);
    expect(warningsMatching("filename collision")).toHaveLength(1);
  });

  it("prunes a ledger row once nothing on disk is named after its stem", () => {
    const store = newStore();
    store.setChatTitle(ALEX_UNDERSCORE, "Alex");
    store.clearSdkSessionId(ALEX_UNDERSCORE);
    const stem = legacyTranscriptFileStem(ALEX_UNDERSCORE);
    expect(readLedger().stems[stem])
      .toEqual([ALEX_UNDERSCORE]);

    expect(store.pruneLegacyStemLedger()).toEqual([stem]);
    expect(readLedger().stems)
      .toEqual({});
  });

  it("keeps a ledger row whose stem is still a live filename", () => {
    const store = newStore();
    store.append("dm:alice", msg("hello")); // stable stem: dm_alice.jsonl
    store.setChatTitle("dm:alice", "Alice");
    store.clearSdkSessionId("dm:alice");
    expect(store.pruneLegacyStemLedger()).toEqual([]);
    expect(readLedger().stems.dm_alice)
      .toEqual(["dm:alice"]);
  });

  it("leaves the everyday keys out of the migration path entirely", () => {
    // `dm:shuai`, `telegram:-100…` and `heartbeat` keep their legacy stem, so
    // the migration has nothing to move for them: no transcript lock is ever
    // taken, nothing is renamed, no sidecar or quarantine file appears, and the
    // ledger is not written. All that runs is the ownership probe — an in-memory
    // scan of the registry and the session cache plus one `stat` of the ledger
    // path, which does not exist on a normal install.
    const store = newStore();
    for (const key of ["dm:shuai", "telegram:-100123", "heartbeat"]) {
      expect(transcriptFileStem(key)).toBe(legacyTranscriptFileStem(key));
      store.append(key, msg(`hello from ${key}`));
      store.append(key, msg(`again from ${key}`));
      expect(store.get(key).messages.map((m) => m.content))
        .toEqual([`hello from ${key}`, `again from ${key}`]);
    }

    expect(readdirSync(testDir).sort()).toEqual([
      "dm_shuai.jsonl", "heartbeat.jsonl", "telegram_-100123.jsonl",
    ]);
    expect(existsSync(join(testDir, "_transcripts.lock"))).toBe(false);
    expect(existsSync(LEDGER())).toBe(false);
    expect(store.migrationStatus())
      .toEqual({ settled: true, deferred: [], ambiguous: [], sidecars: [], orphans: [] });

    // And a second process over the same directory does no work either.
    info.mockClear();
    const second = newStore();
    expect(second.get("dm:shuai").messages).toHaveLength(2);
    expect(loggedCollisionFreeMove()).toBe(false);
    expect(warningsMatching("filename collision")).toHaveLength(0);
  });
});

describe("a deferred transcript migration is retried, never forgotten", () => {
  const T1 = Date.parse("2026-02-01T00:00:00Z");
  const T2 = Date.parse("2026-02-02T00:00:00Z");
  const T3 = Date.parse("2026-02-03T00:00:00Z");


  function seedLegacyActive(key: string): string {
    const legacy = legacyTranscriptFileStem(key);
    const path = join(testDir, `${legacy}.jsonl`);
    writeFileSync(path, record("legacy one", T1, 1) + record("legacy two", T2, 2));
    return path;
  }

  function seqsIn(file: string): number[] {
    return readFileSync(file, "utf-8").trimEnd().split("\n")
      .map((line) => (JSON.parse(line) as { seq: number }).seq);
  }


  it("recovers the whole history after a lock timeout, an append, and a restart", () => {
    // THE REVIEWER'S REPRODUCTION. The attempt is deferred, the triggering
    // message lands under the new stem, and both files then exist — which the
    // first version of this code read as "leave the legacy file alone", i.e.
    // every older message present on disk and reachable from nothing.
    const legacyPath = seedLegacyActive(ALEX_DOT);
    const stem = transcriptFileStem(ALEX_DOT);
    const newPath = join(testDir, `${stem}.jsonl`);

    const lockDir = holdTranscriptLockIn(testDir);
    const first = newStore();
    first.setSdkSessionId(ALEX_DOT, "sdk-1");
    first.append(ALEX_DOT, msg("arrived while the lock was held", T3));
    expect(existsSync(legacyPath)).toBe(true);
    expect(existsSync(newPath)).toBe(true);
    expect(warningsMatching("another process holds the transcript lock")).toHaveLength(1);

    // The holder finishes and the daemon restarts.
    rmSync(lockDir, { recursive: true, force: true });
    const second = newStore();
    const session = second.get(ALEX_DOT);

    // The legacy file was RENAMED to a sidecar, not merged: nothing was rewritten.
    expect(existsSync(legacyPath)).toBe(false);
    expect(sidecarFiles()).toEqual([expect.stringMatching(/^imessage_.*\.legacy-\d{8}-\d{6}\.jsonl$/)]);
    expect(readFileSync(join(testDir, sidecarFiles()[0]), "utf-8"))
      .toBe(record("legacy one", T1, 1) + record("legacy two", T2, 2));

    // …and every reader covers it.
    expect(session.messages.map((m) => m.content))
      .toEqual(["legacy one", "legacy two", "arrived while the lock was held"]);
    expect(session.createdAt).toBe(T1);
    expect(second.searchTranscript(ALEX_DOT, {}).map((m) => m.content))
      .toEqual(["legacy one", "legacy two", "arrived while the lock was held"]);
    expect(second.searchTranscript(ALEX_DOT, { query: "legacy" })).toHaveLength(2);
    expect(second.countRecentUserMessages(ALEX_DOT)).toBe(3);
  });

  it("keeps the active file's seq run to itself: the sidecar seeds nothing", () => {
    // `getLastSeq` must not continue from a sidecar. The sidecar's run and the
    // active file's run are independent, and only the active file's has to stay
    // unique — rotation reads a re-used seq as "already archived" and drops the
    // record, and rotation cannot see sidecars at all.
    const stem = transcriptFileStem(ALEX_DOT);
    const legacyPath = seedLegacyActive(ALEX_DOT);          // seq 1, 2
    const activePath = join(testDir, `${stem}.jsonl`);
    writeFileSync(activePath, record("post-migration", T3, 1)); // seq 1 again

    const store = newStore();
    store.setSdkSessionId(ALEX_DOT, "sdk-1");
    expect(store.get(ALEX_DOT).messages.map((m) => m.content))
      .toEqual(["legacy one", "legacy two", "post-migration"]);
    expect(existsSync(legacyPath)).toBe(false);

    store.append(ALEX_DOT, msg("next", Date.parse("2026-02-04T00:00:00Z")));
    // 2, not 3: the sidecar's highest seq is invisible here.
    expect(seqsIn(activePath)).toEqual([1, 2]);
    expect(new Set(seqsIn(activePath)).size).toBe(2);
    // The sidecar was not rewritten.
    expect(seqsIn(join(testDir, sidecarFiles()[0]))).toEqual([1, 2]);
  });

  it("hides the sidecar from rotation: an archive name is derived, never matched", () => {
    // A sidecar that looks like an archive (`_archive_<stem>_<M>.legacy-<ts>.jsonl`)
    // is read by search, but rotation appends to `_archive_<stem>_<M>.jsonl` and
    // must never see or rewrite the sidecar.
    const stem = transcriptFileStem(ALEX_DOT);
    const sidecarName = `_archive_${stem}_2026-01.legacy-20260301-120000.jsonl`;
    writeFileSync(join(testDir, sidecarName), record("archived legacy january", Date.parse("2026-01-05T00:00:00Z"), 9));
    const before = readFileSync(join(testDir, sidecarName), "utf-8");

    // rotateBytes: 1 forces a rotation on the first `get()`.
    const store = newStore(testDir, { rotateBytes: 1 });
    store.append(ALEX_DOT, msg("january, current", Date.parse("2026-01-20T00:00:00Z")));
    store.append(ALEX_DOT, msg("march", Date.parse("2026-03-02T00:00:00Z")));
    // A fresh store rotates on first access; nothing may be merged into the sidecar.
    const reloaded = newStore(testDir, { rotateBytes: 1 });
    reloaded.get(ALEX_DOT);

    expect(readFileSync(join(testDir, sidecarName), "utf-8")).toBe(before);
    // Search still covers it, and the rotation archive is a separate file.
    expect(reloaded.searchTranscript(ALEX_DOT, { query: "archived legacy" })).toHaveLength(1);
    expect(existsSync(join(testDir, `_archive_${stem}_2026-01.jsonl`))).toBe(true);
  });

  it("carries the archives across too when the active file has to become a sidecar", () => {
    // Reviewer's item 6: a refused active file used to leave the archives
    // half-adopted. Nothing legacy-named may survive the pass.
    const legacy = legacyTranscriptFileStem(ALEX_DOT);
    const stem = transcriptFileStem(ALEX_DOT);
    const legacyPath = seedLegacyActive(ALEX_DOT);
    writeFileSync(join(testDir, `_archive_${legacy}_2026-01.jsonl`), record("january", Date.parse("2026-01-05T00:00:00Z"), 0));
    writeFileSync(join(testDir, `${stem}.jsonl`), record("post-migration", T3, 1));

    const store = newStore();
    store.setSdkSessionId(ALEX_DOT, "sdk-1");
    const session = store.get(ALEX_DOT);

    expect(existsSync(legacyPath)).toBe(false);
    expect(existsSync(join(testDir, `_archive_${legacy}_2026-01.jsonl`))).toBe(false);
    expect(existsSync(join(testDir, `_archive_${stem}_2026-01.jsonl`))).toBe(true);
    expect(session.createdAt).toBe(Date.parse("2026-01-05T00:00:00Z"));
    expect(store.searchTranscript(ALEX_DOT, {}).map((m) => m.content))
      .toEqual(["january", "legacy one", "legacy two", "post-migration"]);
  });

  it("sidecars a legacy archive whose month already exists under the new stem", () => {
    const legacy = legacyTranscriptFileStem(ALEX_DOT);
    const stem = transcriptFileStem(ALEX_DOT);
    writeFileSync(join(testDir, `_archive_${legacy}_2026-01.jsonl`), record("legacy january", Date.parse("2026-01-05T00:00:00Z"), 7));
    writeFileSync(join(testDir, `_archive_${stem}_2026-01.jsonl`), record("new january", Date.parse("2026-01-20T00:00:00Z"), 1));

    const store = newStore();
    store.setSdkSessionId(ALEX_DOT, "sdk-1");
    expect(store.searchTranscript(ALEX_DOT, {}).map((m) => m.content)).toEqual(["legacy january", "new january"]);
    expect(existsSync(join(testDir, `_archive_${legacy}_2026-01.jsonl`))).toBe(false);
    expect(sidecarFiles()).toEqual([
      expect.stringMatching(new RegExp(`^_archive_${stem.replace(".", "\\.")}_2026-01\\.legacy-\\d{8}-\\d{6}\\.jsonl$`)),
    ]);
    // Neither file was renumbered.
    expect(seqsIn(join(testDir, `_archive_${stem}_2026-01.jsonl`))).toEqual([1]);
    expect(seqsIn(join(testDir, sidecarFiles()[0]))).toEqual([7]);
  });

  describe("every crash point converges on re-run", () => {
    /** Seed the full legacy family plus whatever the post-crash state says is
     *  already under the new stem. */
    function seedFamily(): { legacy: string; stem: string } {
      const legacy = legacyTranscriptFileStem(ALEX_DOT);
      writeFileSync(join(testDir, `${legacy}.jsonl`), record("legacy active", T3, 3));
      writeFileSync(join(testDir, `_archive_${legacy}_2026-01.jsonl`), record("legacy january", T1, 1));
      writeFileSync(join(testDir, `_archive_${legacy}_2026-02.jsonl`), record("legacy february", T2, 2));
      return { legacy, stem: transcriptFileStem(ALEX_DOT) };
    }

    /** Finish whatever state the directory is in and assert convergence. */
    function runAndAssert(expected: string[]): void {
      const store = newStore();
      store.setSdkSessionId(ALEX_DOT, "sdk-1");
      store.get(ALEX_DOT);
      const legacy = legacyTranscriptFileStem(ALEX_DOT);
      // Nothing legacy-named survives. Exact on the active file, because the NEW
      // stem is `<legacy>.<hash>` and a prefix test would match it too.
      expect(readdirSync(testDir).filter((n) =>
        n === `${legacy}.jsonl`
        || (n.startsWith(`_archive_${legacy}_`) && /^\d{4}-\d{2}\.jsonl$/.test(n.slice(`_archive_${legacy}_`.length)))))
        .toEqual([]);
      // …every record is readable exactly once…
      const contents = store.searchTranscript(ALEX_DOT, {}).map((m) => m.content);
      expect(contents.sort()).toEqual([...expected].sort());
      expect(new Set(contents).size).toBe(contents.length);
      // …and the pass is settled, so it will not run again.
      expect(store.migrationStatus().settled).toBe(true);
      expect(store.migrationStatus().deferred).toEqual([]);
    }

    const ALL = ["legacy january", "legacy february", "legacy active"];

    it("crash before the first rename", () => {
      seedFamily();
      runAndAssert(ALL);
    });

    it("crash after the active file was renamed", () => {
      const { legacy, stem } = seedFamily();
      renameSync(join(testDir, `${legacy}.jsonl`), join(testDir, `${stem}.jsonl`));
      runAndAssert(ALL);
    });

    it("crash after the active file and one archive were renamed", () => {
      const { legacy, stem } = seedFamily();
      renameSync(join(testDir, `${legacy}.jsonl`), join(testDir, `${stem}.jsonl`));
      renameSync(join(testDir, `_archive_${legacy}_2026-02.jsonl`), join(testDir, `_archive_${stem}_2026-02.jsonl`));
      runAndAssert(ALL);
    });

    it("crash after the active file became a sidecar", () => {
      const { legacy, stem } = seedFamily();
      writeFileSync(join(testDir, `${stem}.jsonl`), record("post-migration", Date.parse("2026-02-04T00:00:00Z"), 1));
      renameSync(join(testDir, `${legacy}.jsonl`), join(testDir, `${stem}.legacy-20260301-120000.jsonl`));
      runAndAssert([...ALL, "post-migration"]);
    });

    it("crash after the whole family moved (a pure no-op re-run)", () => {
      const { legacy, stem } = seedFamily();
      renameSync(join(testDir, `${legacy}.jsonl`), join(testDir, `${stem}.jsonl`));
      renameSync(join(testDir, `_archive_${legacy}_2026-01.jsonl`), join(testDir, `_archive_${stem}_2026-01.jsonl`));
      renameSync(join(testDir, `_archive_${legacy}_2026-02.jsonl`), join(testDir, `_archive_${stem}_2026-02.jsonl`));
      info.mockClear();
      runAndAssert(ALL);
      expect(loggedCollisionFreeMove()).toBe(false);
    });

    it("crash between the active rename and a sidecar the same pass created", () => {
      // The interesting mixed state: one file moved cleanly, the next had to
      // become a sidecar, and the third never ran.
      const { legacy, stem } = seedFamily();
      renameSync(join(testDir, `${legacy}.jsonl`), join(testDir, `${stem}.jsonl`));
      writeFileSync(join(testDir, `_archive_${stem}_2026-02.jsonl`), record("new february", T2 + 1000, 1));
      renameSync(
        join(testDir, `_archive_${legacy}_2026-02.jsonl`),
        join(testDir, `_archive_${stem}_2026-02.legacy-20260301-120000.jsonl`),
      );
      runAndAssert([...ALL, "new february"]);
    });
  });

  it("retries inside the same process once the throttle elapses", () => {
    // A deferred attempt must not be recorded as a completed check. Nothing here
    // restarts the store, so only a genuine retry can recover the history.
    const legacyPath = seedLegacyActive(ALEX_DOT);
    const lockDir = holdTranscriptLockIn(testDir);
    const store = newStore();
    store.setSdkSessionId(ALEX_DOT, "sdk-1");
    store.append(ALEX_DOT, msg("arrived while the lock was held", T3));
    expect(store.get(ALEX_DOT).messages.map((m) => m.content)).toEqual(["arrived while the lock was held"]);
    expect(store.migrationStatus().deferred).toEqual([ALEX_DOT]);

    rmSync(lockDir, { recursive: true, force: true });
    // Past TRANSCRIPT_MIGRATION_RETRY_MS. Fake timers only while the lock is
    // free, so nothing waits on a deadline that can no longer be reached.
    vi.useFakeTimers();
    try {
      vi.setSystemTime(Date.now() + 61_000);
      expect(store.get(ALEX_DOT).messages.map((m) => m.content))
        .toEqual(["legacy one", "legacy two", "arrived while the lock was held"]);
    } finally {
      vi.useRealTimers();
    }
    expect(existsSync(legacyPath)).toBe(false);
    expect(store.migrationStatus().settled).toBe(true);
  });

  it("refuses an ambiguous legacy file even when both names exist", () => {
    const legacy = legacyTranscriptFileStem(ALEX_DOT);
    const stem = transcriptFileStem(ALEX_DOT);
    const store = newStore();
    store.setSdkSessionId(ALEX_DOT, "sdk-dot");
    store.setSdkSessionId(ALEX_UNDERSCORE, "sdk-underscore");
    writeFileSync(join(testDir, `${legacy}.jsonl`), record("mixed history", T1, 1));
    writeFileSync(join(testDir, `${stem}.jsonl`), record("mine alone", T2, 1));

    expect(store.get(ALEX_DOT).messages.map((m) => m.content)).toEqual(["mine alone"]);
    expect(readFileSync(join(testDir, `${legacy}.jsonl`), "utf-8")).toContain("mixed history");
    expect(sidecarFiles()).toEqual([]);
    expect(warningsMatching("filename collision")).toHaveLength(1);
  });

  it("does not re-key a session whose legacy migration has not settled", () => {
    // `migrateSessionKeyLocked` renames `transcriptPath(oldKey)`, and while the
    // migration is outstanding we do not know which files that is.
    seedLegacyActive(ALEX_DOT);
    const lockDir = holdTranscriptLockIn(testDir);
    const store = newStore();
    store.setSdkSessionId(ALEX_DOT, "sdk-1");

    expect(() => store.migrateSessionKey(ALEX_DOT, "dm:alex")).toThrow(/has not settled/);
    expect(readFileSync(join(testDir, "_sessions.json"), "utf-8")).toContain(ALEX_DOT);
    expect(existsSync(join(testDir, "dm_alex.jsonl"))).toBe(false);

    // Once the holder is gone and the throttle elapses, the re-key goes through.
    rmSync(lockDir, { recursive: true, force: true });
    vi.useFakeTimers();
    try {
      vi.setSystemTime(Date.now() + 61_000);
      store.migrateSessionKey(ALEX_DOT, "dm:alex");
    } finally {
      vi.useRealTimers();
    }
    expect(store.searchTranscript("dm:alex", {}).map((m) => m.content)).toEqual(["legacy one", "legacy two"]);
  });

  it("sidecars the old key's transcript when the unified name is already in use", () => {
    // `migrateSessionKeyLocked`'s own both-exist hole: it used to require
    // `!existsSync(new)` and otherwise abandon the old file on disk.
    const store = newStore();
    store.setSdkSessionId(ALEX_DOT, "sdk-1");
    store.append(ALEX_DOT, msg("from the channel key", T1));
    store.append("dm:alex", msg("already under the unified key", T2));

    store.migrateSessionKey(ALEX_DOT, "dm:alex");

    expect(existsSync(join(testDir, `${transcriptFileStem(ALEX_DOT)}.jsonl`))).toBe(false);
    expect(sidecarFiles()).toEqual([expect.stringMatching(/^dm_alex\.legacy-\d{8}-\d{6}\.jsonl$/)]);
    expect(store.searchTranscript("dm:alex", {}).map((m) => m.content))
      .toEqual(["from the channel key", "already under the unified key"]);
    expect(store.get("dm:alex").messages.map((m) => m.content))
      .toEqual(["from the channel key", "already under the unified key"]);
    expect(warningsMatching("kept as a read-only sidecar")).toHaveLength(1);
  });

  it("carries an existing sidecar across a re-key", () => {
    // A reader can see a sidecar, so a re-key that cannot would lose history.
    const stem = transcriptFileStem(ALEX_DOT);
    writeFileSync(join(testDir, `${stem}.legacy-20260301-120000.jsonl`), record("older, sidecarred", T1, 1));
    const store = newStore();
    store.setSdkSessionId(ALEX_DOT, "sdk-1");
    store.append(ALEX_DOT, msg("newer", T2));

    store.migrateSessionKey(ALEX_DOT, "dm:alex");

    expect(sidecarFiles()).toEqual([expect.stringMatching(/^dm_alex\.legacy-\d{8}-\d{6}\.jsonl$/)]);
    expect(store.searchTranscript("dm:alex", {}).map((m) => m.content)).toEqual(["older, sidecarred", "newer"]);
  });
});

describe("a stable-stem key that turns out to share its filename", () => {
  // `dm:a:b` keeps `dm_a_b.jsonl`; `dm:a_b` takes a hash suffix but has the same
  // LEGACY stem, so the stable key is the one sitting on the shared file. The
  // version that skipped the ownership check for stable stems left it reading a
  // mixed transcript forever (codex #2).
  const STABLE = "dm:a:b";
  const SUFFIXED = "dm:a_b";

  it("parks the mixed family under `.ambiguous-` and starts both keys fresh", () => {
    expect(legacyTranscriptFileStem(STABLE)).toBe(legacyTranscriptFileStem(SUFFIXED));
    expect(transcriptFileStem(STABLE)).toBe("dm_a_b");

    const store = newStore();
    store.setSdkSessionId(SUFFIXED, "sdk-underscore"); // the other owner is known
    writeFileSync(join(testDir, "dm_a_b.jsonl"), JSON.stringify(msg("mixed history")) + "\n");
    writeFileSync(
      join(testDir, "_archive_dm_a_b_2026-01.jsonl"),
      JSON.stringify(msg("mixed january", Date.parse("2026-01-05T00:00:00Z"))) + "\n",
    );

    expect(store.get(STABLE).messages).toEqual([]);
    expect(store.searchTranscript(STABLE, {})).toEqual([]);
    expect(existsSync(join(testDir, "dm_a_b.jsonl"))).toBe(false);
    expect(quarantinedFiles()).toEqual([
      expect.stringMatching(/^_archive_dm_a_b_2026-01\.ambiguous-\d{8}-\d{6}\.jsonl$/),
      expect.stringMatching(/^dm_a_b\.ambiguous-\d{8}-\d{6}\.jsonl$/),
    ]);
    // Preserved, not deleted.
    expect(readFileSync(join(testDir, quarantinedFiles()[1]), "utf-8")).toContain("mixed history");
    expect(warningsMatching("filename collision")).toHaveLength(1);

    // Both keys now write to distinct files, and neither reads the parked one.
    store.append(STABLE, msg("from the colon key"));
    store.append(SUFFIXED, msg("from the underscore key"));
    expect(readFileSync(join(testDir, "dm_a_b.jsonl"), "utf-8")).toContain("from the colon key");
    expect(readFileSync(join(testDir, "dm_a_b.jsonl"), "utf-8")).not.toContain("mixed history");
    expect(store.searchTranscript(STABLE, {}).map((m) => m.content)).toEqual(["from the colon key"]);
    expect(store.searchTranscript(SUFFIXED, {}).map((m) => m.content)).toEqual(["from the underscore key"]);
  });

  it("does not park the fresh file again on the next start", () => {
    // The `.ambiguous-` file IS the record that the decision was taken. Without
    // it, every restart would quarantine the history written since the last one.
    const first = newStore();
    first.setSdkSessionId(SUFFIXED, "sdk-underscore");
    writeFileSync(join(testDir, "dm_a_b.jsonl"), JSON.stringify(msg("mixed history")) + "\n");
    first.get(STABLE);
    first.append(STABLE, msg("mine now"));
    expect(quarantinedFiles()).toHaveLength(1);

    const second = newStore();
    expect(second.get(STABLE).messages.map((m) => m.content)).toEqual(["mine now"]);
    expect(quarantinedFiles()).toHaveLength(1);
    expect(readFileSync(join(testDir, "dm_a_b.jsonl"), "utf-8")).toContain("mine now");
  });

  it("reports the stem in migrationStatus", () => {
    const store = newStore();
    store.setSdkSessionId(SUFFIXED, "sdk-underscore");
    writeFileSync(join(testDir, "dm_a_b.jsonl"), JSON.stringify(msg("mixed history")) + "\n");
    store.get(STABLE);
    expect(store.migrationStatus().ambiguous).toEqual(["dm_a_b"]);
    // Read off the directory, so a fresh process sees it too.
    expect(newStore().migrationStatus().ambiguous).toEqual(["dm_a_b"]);
  });

  it("leaves a stable key alone when nothing else claims its stem", () => {
    const store = newStore();
    writeFileSync(join(testDir, "dm_alice.jsonl"), JSON.stringify(msg("just mine")) + "\n");
    expect(store.get("dm:alice").messages.map((m) => m.content)).toEqual(["just mine"]);
    expect(quarantinedFiles()).toEqual([]);
    expect(warningsMatching("filename collision")).toHaveLength(0);
  });
});

describe("ownership is compared case-folded", () => {
  // APFS and NTFS fold case, so `imessage_A.b`-shaped and `imessage_a.b`-shaped
  // legacy stems are ONE file there. Comparing them verbatim answered "sole
  // owner" for a file two keys share (codex #1).
  const UPPER_KEY = "imessage:A.b";
  const LOWER_KEY = "imessage:a.b";

  it("refuses a legacy file whose other owner differs only in case", () => {
    expect(legacyTranscriptFileStem(UPPER_KEY)).not.toBe(legacyTranscriptFileStem(LOWER_KEY));
    expect(legacyTranscriptFileStem(UPPER_KEY).toLowerCase())
      .toBe(legacyTranscriptFileStem(LOWER_KEY).toLowerCase());

    const store = newStore();
    store.setSdkSessionId(UPPER_KEY, "sdk-upper");
    const legacyPath = join(testDir, `${legacyTranscriptFileStem(LOWER_KEY)}.jsonl`);
    writeFileSync(legacyPath, JSON.stringify(msg("possibly shared")) + "\n");

    expect(store.get(LOWER_KEY).messages).toEqual([]);
    expect(existsSync(legacyPath)).toBe(true);
    const collisions = warningsMatching("filename collision");
    expect(collisions).toHaveLength(1);
    expect((collisions[0][0] as { keys: string[] }).keys).toContain(UPPER_KEY);
  });

  it("finds a case-only partner recorded in the ledger under the other casing", () => {
    const first = newStore();
    first.setChatTitle(UPPER_KEY, "A");
    first.clearSdkSessionId(UPPER_KEY); // stub removed, ownership recorded
    const ledger = JSON.parse(readFileSync(join(testDir, "_legacy_stems.json"), "utf-8")) as
      { stems: Record<string, string[]> };
    expect(Object.keys(ledger.stems)).toEqual([legacyTranscriptFileStem(UPPER_KEY)]);

    const legacyPath = join(testDir, `${legacyTranscriptFileStem(LOWER_KEY)}.jsonl`);
    writeFileSync(legacyPath, JSON.stringify(msg("possibly shared")) + "\n");
    const second = newStore();
    warn.mockClear();
    expect(second.get(LOWER_KEY).messages).toEqual([]);
    expect(existsSync(legacyPath)).toBe(true);
    expect(warningsMatching("filename collision")).toHaveLength(1);
  });
});

describe("writers never see a sidecar or a quarantined file", () => {
  const STEM = () => transcriptFileStem(ALEX_DOT);

  it("does not list a `.legacy-` or `.ambiguous-` name as a rotation archive", () => {
    const store = newStore();
    const stem = STEM();
    // Everything here is named like an archive right up to the strict remainder.
    for (const name of [
      `_archive_${stem}_2026-01.legacy-20260301-120000.jsonl`,
      `_archive_${stem}_2026-01.ambiguous-20260301-120000.jsonl`,
      `_archive_${stem}_2026-01.jsonl.premerge-bak`,
      `_archive_${stem}_2026-1.jsonl`,
      `_archive_${stem}_2026-01-extra.jsonl`,
    ]) {
      writeFileSync(join(testDir, name), JSON.stringify(msg("not an archive")) + "\n");
    }
    writeFileSync(join(testDir, `_archive_${stem}_2026-02.jsonl`), JSON.stringify(msg("a real archive")) + "\n");

    // A re-key renames exactly the writer-side family, so what it moved IS the
    // archive list.
    store.setSdkSessionId(ALEX_DOT, "sdk-1");
    store.migrateSessionKey(ALEX_DOT, "dm:alex");

    expect(existsSync(join(testDir, "_archive_dm_alex_2026-02.jsonl"))).toBe(true);
    expect(existsSync(join(testDir, `_archive_${stem}_2026-01.ambiguous-20260301-120000.jsonl`))).toBe(true);
    expect(existsSync(join(testDir, `_archive_${stem}_2026-01.jsonl.premerge-bak`))).toBe(true);
    expect(existsSync(join(testDir, `_archive_${stem}_2026-1.jsonl`))).toBe(true);
    expect(existsSync(join(testDir, `_archive_${stem}_2026-01-extra.jsonl`))).toBe(true);
    // The sidecar IS carried, because readers see it — under the new base.
    expect(existsSync(join(testDir, `_archive_${stem}_2026-01.legacy-20260301-120000.jsonl`))).toBe(false);
    expect(readdirSync(testDir).some((n) => /^_archive_dm_alex_2026-01\.legacy-/.test(n))).toBe(true);
  });

  it("never matches a sidecar as the active file", () => {
    const store = newStore();
    const stem = STEM();
    const sidecarPath = join(testDir, `${stem}.legacy-20260301-120000.jsonl`);
    const sidecarBytes = JSON.stringify(msg("history", Date.parse("2026-02-01T00:00:00Z"))) + "\n";
    writeFileSync(sidecarPath, sidecarBytes);
    store.append(ALEX_DOT, msg("live", Date.parse("2026-03-01T00:00:00Z")));

    // The append went to `<stem>.jsonl`, and the sidecar is byte-for-byte what
    // it was: a writer cannot resolve to it, so nothing can rewrite it.
    expect(readFileSync(join(testDir, `${stem}.jsonl`), "utf-8")).toContain("live");
    expect(readFileSync(join(testDir, `${stem}.jsonl`), "utf-8")).not.toContain("history");
    expect(readFileSync(sidecarPath, "utf-8")).toBe(sidecarBytes);
    // …and a read covers both.
    expect(store.searchTranscript(ALEX_DOT, {}).map((m) => m.content)).toEqual(["history", "live"]);
  });
});

describe("seq allocation over a transcript that is not monotonic", () => {
  it("continues from the highest seq in the tail, not the newest one", () => {
    // A hand-repaired transcript (or one restored from two backups) can leave
    // the tail out of order. Taking the NEWEST record's seq there hands a number
    // out twice — and rotation reads a seq it has already archived as "already
    // archived" and DROPS the record, so a reused seq is data loss rather than
    // cosmetics. Independently correct, which is why it survived the fold it was
    // first written for.
    const key = "dm:shuai";
    const file = join(testDir, "dm_shuai.jsonl");
    writeFileSync(
      file,
      JSON.stringify({ ...msg("older, higher seq", Date.parse("2026-02-01T00:00:00Z")), seq: 5 }) + "\n"
      + JSON.stringify({ ...msg("newer, lower seq", Date.parse("2026-02-02T00:00:00Z")), seq: 3 }) + "\n",
    );

    const store = newStore();
    store.append(key, msg("next", Date.parse("2026-02-03T00:00:00Z")));

    const seqs = readFileSync(file, "utf-8").trimEnd().split("\n")
      .map((line) => (JSON.parse(line) as { seq: number }).seq);
    expect(seqs).toEqual([5, 3, 6]);
    expect(new Set(seqs).size).toBe(seqs.length);
  });
});

describe("a sidecar is NOT ordered by the filename it sits beside", () => {
  // The first version of the read set promised it was: "a sidecar is strictly
  // older than the file beside it". Both reviewers found that false twice over —
  // `migrateSessionKeyLocked` sidecars a transcript that ran IN PARALLEL with the
  // one it lands beside (two live sessions being unified), and a legacy active
  // file an unmigrated process kept appending to is newer than parts of the
  // archive it ends up next to. Everything below is a reader that leaned on the
  // promise.
  const JUL = Date.parse("2026-07-15T00:00:00Z");
  const AUG = Date.parse("2026-08-15T00:00:00Z");
  const SEP = Date.parse("2026-09-15T00:00:00Z");

  /** A September active file, a JULY sidecar beside it, an AUGUST archive behind
   *  both: the layout the reviewers reproduced. */
  function seedOutOfOrderFamily(): string {
    const stem = transcriptFileStem(ALEX_DOT);
    writeFileSync(join(testDir, `${stem}.jsonl`), record("september", SEP, 6));
    writeFileSync(join(testDir, `${stem}.legacy-20260901-000000.jsonl`), record("july", JUL, 1));
    writeFileSync(join(testDir, `_archive_${stem}_2026-08.jsonl`), record("august", AUG, 5));
    return stem;
  }

  it("does not abandon the files behind a sidecar when a lower bound is passed", () => {
    // `recall_conversation`'s `after` is the live path: the July sidecar sits
    // between the active file and the August archive, so a `break outer` on it
    // returned NOTHING from August while the record sat on disk.
    seedOutOfOrderFamily();
    const store = newStore();

    expect(store.searchTranscript(ALEX_DOT, { fromTime: AUG - 1 }).map((m) => m.content))
      .toEqual(["august", "september"]);
    expect(store.searchTranscript(ALEX_DOT, { fromTime: JUL, toTime: AUG }).map((m) => m.content))
      .toEqual(["july", "august"]);
    expect(store.searchTranscript(ALEX_DOT, {}).map((m) => m.content))
      .toEqual(["july", "august", "september"]);
  });

  it("orders the loaded tail by the records, so updatedAt is the newest one", () => {
    // The re-key shape: two sessions that were live at the same time, one of them
    // now a sidecar. A positional merge put Thursday before Monday.
    const stem = transcriptFileStem(ALEX_DOT);
    const MON = Date.parse("2026-09-07T00:00:00Z");
    const TUE = Date.parse("2026-09-08T00:00:00Z");
    const WED = Date.parse("2026-09-09T00:00:00Z");
    const THU = Date.parse("2026-09-10T00:00:00Z");
    writeFileSync(join(testDir, `${stem}.jsonl`), record("monday", MON, 1) + record("wednesday", WED, 2));
    writeFileSync(
      join(testDir, `${stem}.legacy-20260901-000000.jsonl`),
      record("tuesday", TUE, 1) + record("thursday", THU, 2),
    );

    const session = newStore().get(ALEX_DOT);
    expect(session.messages.map((m) => m.content)).toEqual(["monday", "tuesday", "wednesday", "thursday"]);
    expect(session.messages.map((m) => m.timestamp)).toEqual([MON, TUE, WED, THU]);
    expect(session.updatedAt).toBe(THU);
    expect(session.createdAt).toBe(MON);
  });

  it("takes the oldest record across the whole family for createdAt", () => {
    seedOutOfOrderFamily();
    // Walking oldest-file-first and stopping at the first record it found read
    // the August archive and reported August.
    expect(newStore().get(ALEX_DOT).createdAt).toBe(JUL);
  });

  it("applies seq bounds to the active family only, and keeps sidecar records", () => {
    // `seq` is unique inside the active file and its archives; a sidecar is a
    // different run that no writer continues, so the two scales are not
    // comparable. Bounds over them are therefore ignored rather than silently
    // dropping the records — and a sidecar seq behind the bound must not end the
    // scan, which is what used to lose the archive behind it.
    seedOutOfOrderFamily(); // active seq 6, archive seq 5, sidecar seq 1
    const store = newStore();

    expect(store.searchTranscript(ALEX_DOT, { fromSeq: 6 }).map((m) => m.content))
      .toEqual(["july", "september"]);
    expect(store.searchTranscript(ALEX_DOT, { toSeq: 5 }).map((m) => m.content))
      .toEqual(["july", "august"]);
  });

  it("reads an archive sidecar whose canonical archive is no longer there", () => {
    // An interrupted re-key moves an archive before its sidecars, leaving
    // `_archive_<stem>_<M>.legacy-<ts>.jsonl` with no `_archive_<stem>_<M>.jsonl`.
    // Readers enumerated archive sidecars only inside the canonical-archive loop,
    // so that month was invisible to every reader while `transcriptFamilyMoves`
    // still knew about it.
    const stem = transcriptFileStem(ALEX_DOT);
    const orphan = `_archive_${stem}_2026-07.legacy-20260901-000000.jsonl`;
    writeFileSync(join(testDir, `${stem}.jsonl`), record("september", SEP, 2));
    writeFileSync(join(testDir, orphan), record("july, sidecar only", JUL, 1));

    const store = newStore();
    expect(store.searchTranscript(ALEX_DOT, {}).map((m) => m.content))
      .toEqual(["july, sidecar only", "september"]);
    expect(store.searchTranscript(ALEX_DOT, { query: "sidecar only" })).toHaveLength(1);
    expect(store.get(ALEX_DOT).createdAt).toBe(JUL);
    // …and it is reported as an orphan, which is what an operator acts on.
    expect(store.migrationStatus().orphans).toEqual([orphan]);
  });

  it("counts the active file and the NEWEST sidecar only", () => {
    // Sidecars are never rotated, so counting all of them made this the one
    // reader whose cost grows with every deferred migration the install ever had.
    const stem = transcriptFileStem(ALEX_DOT);
    writeFileSync(join(testDir, `${stem}.jsonl`), record("live", SEP, 1));
    writeFileSync(join(testDir, `${stem}.legacy-20260801-000000.jsonl`), record("older sidecar", AUG, 1));
    writeFileSync(join(testDir, `${stem}.legacy-20260901-000000.jsonl`), record("newest sidecar", SEP - 1, 1));

    expect(newStore().countRecentUserMessages(ALEX_DOT)).toBe(2);
  });

  it("reads a record that an interrupted rotation left in two files twice, rather than dropping a message", () => {
    // A sidecar is never rewritten, so a record the rotation had already appended
    // to an archive before it died is permanently in both files — and the search
    // returns both copies. There is NO dedupe: the only key available is the
    // record itself, so collapsing "duplicates" deleted distinct messages (see
    // the case below). A duplicate read twice is visible and harmless.
    const stem = transcriptFileStem(ALEX_DOT);
    const duplicate = record("rotated twice", AUG, 4);
    writeFileSync(join(testDir, `${stem}.jsonl`), record("september", SEP, 5));
    writeFileSync(join(testDir, `${stem}.legacy-20260901-000000.jsonl`), duplicate);
    writeFileSync(join(testDir, `_archive_${stem}_2026-08.jsonl`), duplicate);

    expect(newStore().searchTranscript(ALEX_DOT, {}).map((m) => m.content))
      .toEqual(["rotated twice", "rotated twice", "september"]);
    // Both copies are still on disk: nothing rewrites a sidecar.
    expect(readFileSync(join(testDir, `${stem}.legacy-20260901-000000.jsonl`), "utf-8")).toBe(duplicate);
    expect(readFileSync(join(testDir, `_archive_${stem}_2026-08.jsonl`), "utf-8")).toBe(duplicate);
  });

  it("returns two senders' identical messages from the same millisecond, both of them", () => {
    // THE REASON THE DEDUPE IS GONE. Its key was (seq, timestamp, role, content),
    // which is exactly equal for two different people saying "ok" in the same
    // millisecond of a group chat — so one of them was deleted from every search
    // and from `recall_conversation`. It also applied WITHIN one file, where a
    // repeated record is not a rotation artefact at all.
    const stem = transcriptFileStem(ALEX_DOT);
    const same = { role: "user" as const, content: "ok", channel: "imessage", timestamp: SEP, seq: 7 };
    writeFileSync(
      join(testDir, `${stem}.jsonl`),
      `${JSON.stringify({ ...same, senderName: "Alex" })}\n${JSON.stringify({ ...same, senderName: "Sam" })}\n`,
    );
    // A sidecar on disk is what puts the search on the unordered path at all.
    writeFileSync(join(testDir, `${stem}.legacy-20260801-000000.jsonl`), record("older", AUG, 1));

    const found = newStore().searchTranscript(ALEX_DOT, { query: "ok" });
    expect(found.map((m) => m.senderName)).toEqual(["Alex", "Sam"]);
  });
});

describe("the migration's move cannot overwrite a live destination", () => {
  const T1 = Date.parse("2026-02-01T00:00:00Z");

  it("converges when a crash landed between the link and the unlink", () => {
    // link+unlink leaves both names on ONE inode for an instant. Under
    // check-then-rename the re-run read that as "the destination is taken" and
    // made a SIDECAR out of the same bytes, so every record was read twice.
    const legacy = legacyTranscriptFileStem(ALEX_DOT);
    const stem = transcriptFileStem(ALEX_DOT);
    const legacyPath = join(testDir, `${legacy}.jsonl`);
    writeFileSync(legacyPath, record("legacy one", T1, 1));
    linkSync(legacyPath, join(testDir, `${stem}.jsonl`));

    const store = newStore();
    store.setSdkSessionId(ALEX_DOT, "sdk-1");

    expect(store.get(ALEX_DOT).messages.map((m) => m.content)).toEqual(["legacy one"]);
    expect(existsSync(legacyPath)).toBe(false);
    expect(sidecarFiles()).toEqual([]);
    expect(store.searchTranscript(ALEX_DOT, {}).map((m) => m.content)).toEqual(["legacy one"]);
    expect(store.migrationStatus().settled).toBe(true);
    // And the mode in use is on the record exactly once.
    expect(debugMatching("link+unlink")).toHaveLength(1);
  });

  it("finishes an interrupted SIDECAR claim instead of claiming a second one", () => {
    // The destination was taken, so the claim was a link to
    // `<stem>.legacy-<T1>.jsonl` — and its `unlink` of the source never ran. The
    // retry runs in a LATER second, so it used to claim `<stem>.legacy-<T2>.jsonl`
    // and leave two readable copies of the same history; sidecars are never
    // rewritten, so that duplicate was permanent and every record in it was read
    // twice.
    const legacy = legacyTranscriptFileStem(ALEX_DOT);
    const stem = transcriptFileStem(ALEX_DOT);
    const legacyPath = join(testDir, `${legacy}.jsonl`);
    const claimed = `${stem}.legacy-20260201-000000.jsonl`;
    writeFileSync(join(testDir, `${stem}.jsonl`), record("live", T1 + 1_000, 1));
    writeFileSync(legacyPath, record("legacy one", T1, 1));
    linkSync(legacyPath, join(testDir, claimed)); // the interrupted claim
    expect(sidecarFiles()).toEqual([claimed]);

    const store = newStore();
    store.setSdkSessionId(ALEX_DOT, "sdk-1");

    // The records are there once, and no second sidecar was claimed.
    expect(store.get(ALEX_DOT).messages.map((m) => m.content)).toEqual(["legacy one", "live"]);
    expect(sidecarFiles()).toEqual([claimed]);
    expect(existsSync(legacyPath)).toBe(false);
    expect(store.searchTranscript(ALEX_DOT, {}).map((m) => m.content)).toEqual(["legacy one", "live"]);
    expect(store.migrationStatus().settled).toBe(true);
  });
});

describe("parking a shared family is not done until nothing readable is left", () => {
  // `dm:a:b` keeps `dm_a_b.jsonl`, so the mixed file IS its own active name and
  // the family has to be parked. The `.ambiguous-` marker records that the
  // DECISION was taken — the first version read it as "the work finished", so one
  // failed archive rename left mixed archives readable with the key settled.
  const STABLE = "dm:a:b";
  const SUFFIXED = "dm:a_b";
  const DECIDED_AT = "20260301-120000";

  it("parks a mixed archive a previous pass left behind, and leaves the fresh files alone", () => {
    // The crash state: the active file was parked (the marker is the record of
    // that) and the archive rename never ran.
    writeFileSync(
      join(testDir, `dm_a_b.ambiguous-${DECIDED_AT}.jsonl`),
      record("mixed history", Date.parse("2026-02-01T00:00:00Z")),
    );
    writeFileSync(
      join(testDir, "_archive_dm_a_b_2026-02.jsonl"),
      record("mixed february", Date.parse("2026-02-05T00:00:00Z")),
    );
    // …and what this key has written since the decision, which must survive.
    writeFileSync(join(testDir, "dm_a_b.jsonl"), record("mine now", Date.parse("2026-03-05T00:00:00Z")));
    writeFileSync(
      join(testDir, "_archive_dm_a_b_2026-03.jsonl"),
      record("mine, rotated", Date.parse("2026-03-02T00:00:00Z")),
    );

    const store = newStore();
    store.setSdkSessionId(SUFFIXED, "sdk-underscore"); // the other owner is known

    expect(store.get(STABLE).messages.map((m) => m.content)).toEqual(["mine now"]);
    // The mixed archive is out of every readable name, and preserved.
    expect(existsSync(join(testDir, "_archive_dm_a_b_2026-02.jsonl"))).toBe(false);
    const parked = quarantinedFiles().filter((n) => n.startsWith("_archive_dm_a_b_2026-02.ambiguous-"));
    expect(parked).toHaveLength(1);
    expect(readFileSync(join(testDir, parked[0]), "utf-8")).toContain("mixed february");
    // The post-decision files are untouched.
    expect(readFileSync(join(testDir, "dm_a_b.jsonl"), "utf-8")).toContain("mine now");
    expect(existsSync(join(testDir, "_archive_dm_a_b_2026-03.jsonl"))).toBe(true);
    // Nothing mixed is readable any more, and only now is the key settled.
    expect(store.searchTranscript(STABLE, {}).map((m) => m.content)).toEqual(["mine, rotated", "mine now"]);
    expect(store.migrationStatus().settled).toBe(true);
  });

  it("withholds the session while the mixed file is still under the key's own name", () => {
    // The probe said `shared` and the quarantine could not run (the transcript
    // lock is held), so the key's own active filename still holds both histories.
    // `get()` used to ignore the unsettled answer and load it.
    writeFileSync(join(testDir, "dm_a_b.jsonl"), record("mixed history", Date.parse("2026-02-01T00:00:00Z")));
    const store = newStore();
    store.setSdkSessionId(SUFFIXED, "sdk-underscore");
    const lockDir = holdTranscriptLockIn(testDir);

    expect(store.get(STABLE).messages).toEqual([]);
    expect(store.searchTranscript(STABLE, {})).toEqual([]);
    expect(store.migrationStatus().deferred).toEqual([STABLE]);
    expect(warningsMatching("Withholding this session's transcript")).toHaveLength(1);

    // An append still works — and lands in the mixed file, the one window in
    // which that can happen. It is parked with the rest when the retry runs.
    store.append(STABLE, msg("arrived while the quarantine was deferred", Date.parse("2026-03-02T00:00:00Z")));
    expect(readFileSync(join(testDir, "dm_a_b.jsonl"), "utf-8")).toContain("arrived while the quarantine");
    expect(store.get(STABLE).messages.map((m) => m.content))
      .toEqual(["arrived while the quarantine was deferred"]);
    expect(warningsMatching("Withholding this session's transcript")).toHaveLength(1);

    rmSync(lockDir, { recursive: true, force: true });
    vi.useFakeTimers();
    try {
      vi.setSystemTime(Date.now() + 61_000);
      expect(store.get(STABLE).messages).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
    expect(quarantinedFiles()).toHaveLength(1);
    const parked = readFileSync(join(testDir, quarantinedFiles()[0]), "utf-8");
    expect(parked).toContain("mixed history");
    expect(parked).toContain("arrived while the quarantine");
    expect(store.migrationStatus().settled).toBe(true);
  });

  it("keeps withholding when a later probe cannot read its sources (`shared` never downgrades to `unknown`)", () => {
    // The probe said `shared`, the park could not run, the key is withheld. Then
    // the registry becomes unreadable: the probe answers `unknown`. Dropping the
    // withheld cache on that answer reloaded the still-mixed file.
    writeFileSync(join(testDir, "dm_a_b.jsonl"), record("mixed history", Date.parse("2026-02-01T00:00:00Z")));
    const store = newStore();
    store.setSdkSessionId(SUFFIXED, "sdk-underscore");
    const lockDir = holdTranscriptLockIn(testDir);
    expect(store.get(STABLE).messages).toEqual([]);
    expect(warningsMatching("Withholding this session's transcript")).toHaveLength(1);

    // Corrupt the registry so the next probe cannot answer, then retry.
    writeFileSync(join(testDir, "_sessions.json"), "{ this is not json");
    vi.useFakeTimers();
    try {
      vi.setSystemTime(Date.now() + 61_000);
      expect(store.get(STABLE).messages).toEqual([]);
      expect(store.searchTranscript(STABLE, {})).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
    expect(readFileSync(join(testDir, "dm_a_b.jsonl"), "utf-8")).toContain("mixed history");
    rmSync(lockDir, { recursive: true, force: true });
  });

  it("stops serving the withheld empty session when ANOTHER process completed the park", () => {
    // TWO PROCESSES OVER ONE DIRECTORY. A withholds (its park could not run) and
    // caches the empty session; B parks the family and writes the key's fresh
    // history; A's retry then parks nothing, sees B's marker and settles — and
    // used to keep serving that cached empty session, with `getLastSeq` reading
    // the empty tail, so its next append re-issued seq 1 over B's record.
    writeFileSync(join(testDir, "dm_a_b.jsonl"), record("mixed history", Date.parse("2026-02-01T00:00:00Z"), 4));
    const a = newStore();
    a.setSdkSessionId(SUFFIXED, "sdk-underscore"); // the other owner, visible to both
    const lockDir = holdTranscriptLockIn(testDir);
    expect(a.get(STABLE).messages).toEqual([]);
    expect(warningsMatching("Withholding this session's transcript")).toHaveLength(1);
    rmSync(lockDir, { recursive: true, force: true });

    const b = newStore();
    expect(b.get(STABLE).messages).toEqual([]);
    expect(quarantinedFiles()).toHaveLength(1); // the mixed file is parked
    // B's own fresh history, written AFTER the decision (so A's retry leaves it).
    b.append(STABLE, msg("fresh from B"));
    expect(b.get(STABLE).messages.map((m) => m.seq)).toEqual([1]);

    vi.useFakeTimers();
    try {
      vi.setSystemTime(Date.now() + 61_000);
      expect(a.get(STABLE).messages.map((m) => m.content)).toEqual(["fresh from B"]);
      expect(a.migrationStatus().settled).toBe(true);
      a.append(STABLE, msg("after the retry"));
    } finally {
      vi.useRealTimers();
    }
    expect(quarantinedFiles()).toHaveLength(1); // B's fresh file was not parked
    const onDisk = readFileSync(join(testDir, "dm_a_b.jsonl"), "utf-8").trim().split("\n")
      .map((line) => JSON.parse(line) as SessionMessage);
    expect(onDisk.map((m) => m.content)).toEqual(["fresh from B", "after the retry"]);
    expect(onDisk.map((m) => m.seq)).toEqual([1, 2]);
  });
});

describe("one unreadable ledger row is not an unreadable ledger", () => {
  // Refusing the whole file for one bad row deferred EVERY key's migration, and
  // the write path then quarantined the file and rebuilt from `{}` — throwing
  // away the ownership evidence in every row that WAS readable. Rows are read
  // one at a time now.
  it("still refuses a shared file on a GOOD row while another row is malformed", () => {
    // The partner is recorded in a perfectly readable row; a malformed row for an
    // unrelated stem used to make the whole file unreadable, which deferred this
    // key instead of refusing it — and the legacy file then looked adoptable to
    // the next pass that got a readable ledger.
    writeFileSync(LEDGER(), JSON.stringify({
      version: 1,
      stems: {
        dm_a: "not-an-array",
        [legacyTranscriptFileStem(ALEX_DOT)]: [ALEX_UNDERSCORE],
      },
    }));
    const legacyPath = seedSharedLegacyFile();

    const store = newStore();
    expect(store.get(ALEX_DOT).messages).toEqual([]);
    expect(existsSync(legacyPath)).toBe(true);
    const collisions = warningsMatching("filename collision");
    expect(collisions).toHaveLength(1);
    expect((collisions[0][0] as { keys: string[] }).keys).toContain(ALEX_UNDERSCORE);
  });

  it("heals the ledger on the READ path, without waiting for a write", () => {
    // The wedge used to clear only when some write path came along — and the
    // write paths refuse while the ledger is unreadable, so "some write path"
    // could be never.
    writeFileSync(LEDGER(), JSON.stringify({
      version: 1,
      stems: { dm_a: "not-an-array", dm_b: ["dm:b"] },
    }));
    // A key with files of its own, so the ownership probe actually runs (a key
    // with nothing on disk settles before it ever reads the ledger).
    writeFileSync(join(testDir, "dm_alice.jsonl"), record("hello", Date.parse("2026-02-01T00:00:00Z"), 1));
    const store = newStore();

    // A pure read: one key's first touch.
    expect(store.get("dm:alice").messages.map((m) => m.content)).toEqual(["hello"]);

    expect(ledgerCorruptFiles()).toHaveLength(1);
    const quarantinedRows = JSON.parse(readFileSync(join(testDir, ledgerCorruptFiles()[0]), "utf-8")) as
      { stems: Record<string, unknown> };
    expect(quarantinedRows.stems).toEqual({ dm_a: "not-an-array" });
    const kept = readLedger();
    expect(kept.stems).toEqual({ dm_b: ["dm:b"] });
    expect(warningsMatching("Moved unreadable rows out of")).toHaveLength(1);
  });

  it("defers only the stems whose own row was unreadable", () => {
    writeFileSync(LEDGER(), JSON.stringify({ version: 1, stems: { dm_a_b: "not-an-array" } }));
    // One key whose stem's row is fine and has a legacy file to migrate…
    const legacy = legacyTranscriptFileStem(ALEX_DOT);
    writeFileSync(join(testDir, `${legacy}.jsonl`), record("carried", Date.parse("2026-02-01T00:00:00Z"), 1));
    // …and one whose stem is exactly the unreadable row.
    writeFileSync(join(testDir, "dm_a_b.jsonl"), record("unknown ownership", Date.parse("2026-02-02T00:00:00Z"), 1));

    const store = newStore();
    store.setSdkSessionId(ALEX_DOT, "sdk-1");
    expect(store.get(ALEX_DOT).messages.map((m) => m.content)).toEqual(["carried"]);
    expect(existsSync(join(testDir, `${legacy}.jsonl`))).toBe(false);

    // The bad row's stem stays deferred — and keeps serving, because "unknown"
    // here means an unreadable source, not a file known to be shared.
    expect(store.get("dm:a:b").messages.map((m) => m.content)).toEqual(["unknown ownership"]);
    expect(store.migrationStatus().deferred).toEqual(["dm:a:b"]);
    expect(warningsMatching("ownership source could not be read")).toHaveLength(1);
  });

  it("quarantines a wholly unparseable ledger on the read path and keeps failing closed", () => {
    // FAIL CLOSED. An unreadable ledger may name the very second owner that
    // makes this file ambiguous, so "I cannot tell" must not read as "there is
    // no other owner". The message path still works, and nothing throws.
    writeFileSync(LEDGER(), "{not json at all");
    const legacyPath = seedSharedLegacyFile();
    const store = newStore();

    // A pure read quarantines the bytes…
    expect(store.get(ALEX_DOT).messages).toEqual([]);
    expect(ledgerCorruptFiles()).toHaveLength(1);
    expect(readFileSync(join(testDir, ledgerCorruptFiles()[0]), "utf-8")).toBe("{not json at all");
    expect(warningsMatching("was quarantined")).toHaveLength(1);
    // …and the ledger is NOT rebuilt from `{}` on top of them, so the legacy file
    // is still not adoptable even though nothing is named as its owner any more.
    expect(existsSync(LEDGER())).toBe(false);
    expect(existsSync(legacyPath)).toBe(true);
    expect(readFileSync(legacyPath, "utf-8")).toContain("mixed history");
    expect(warningsMatching("Could not load the legacy transcript stem ledger")).toHaveLength(1);
    expect(warningsMatching("an ownership source could not be read")).toHaveLength(1);
    // Deferred, not settled — so a re-key would be refused too.
    expect(store.migrationStatus().deferred).toEqual([ALEX_DOT]);
    expect(store.migrationStatus().settled).toBe(false);

    // The message path still works: appending goes under the key's new name.
    store.append(ALEX_DOT, msg("mine"));
    expect(readFileSync(join(testDir, `${transcriptFileStem(ALEX_DOT)}.jsonl`), "utf-8")).toContain("mine");

    // And a forgetting path refuses rather than recording into a fresh `{}`.
    store.setChatTitle(ALEX_UNDERSCORE, "Alex");
    store.clearSdkSessionId(ALEX_UNDERSCORE);
    expect(readFileSync(REGISTRY(), "utf-8")).toContain(ALEX_UNDERSCORE);
    expect(existsSync(LEDGER())).toBe(false);
    expect(warningsMatching("Keeping the metadata-only session entry")).toHaveLength(1);
  });

  it("keeps a healed stem deferred in a SECOND process, until the `.corrupt-` copy is gone", () => {
    // THE QUARANTINE HAS TO OUTLIVE THE PROCESS THAT MADE IT. Healing rewrites a
    // ledger that parses cleanly, so the fact that this stem's owners were
    // unreadable lived only in process A's fields — process B read the healed
    // ledger, saw no partner, answered `sole` and adopted a file whose other owner
    // was named in nothing but the rows A moved aside.
    writeFileSync(LEDGER(), JSON.stringify({ version: 1, stems: { dm_a_b: "not-an-array" } }));
    writeFileSync(join(testDir, "dm_a_b.jsonl"), record("possibly shared", Date.parse("2026-02-01T00:00:00Z"), 1));

    const a = newStore();
    expect(a.get("dm:a:b").messages.map((m) => m.content)).toEqual(["possibly shared"]);
    expect(a.migrationStatus().deferred).toEqual(["dm:a:b"]);
    expect(ledgerCorruptFiles()).toHaveLength(1);
    // Nothing in the healed ledger says the row was ever there.
    expect(readLedger().stems).toEqual({});

    warn.mockClear();
    const b = newStore();
    b.get("dm:a:b");
    expect(b.migrationStatus().deferred).toEqual(["dm:a:b"]);
    expect(b.migrationStatus().settled).toBe(false);
    const held = warningsMatching("quarantined copy of the legacy transcript stem ledger");
    expect(held).toHaveLength(1);
    expect((held[0][0] as { file: string }).file).toBe(join(testDir, ledgerCorruptFiles()[0]));
    // And the warn says how to release the hold.
    expect(String(held[0][1])).toContain("DELETING THAT `.corrupt-` FILE");

    // Which is exactly what an operator does, and the next process moves on.
    rmSync(join(testDir, ledgerCorruptFiles()[0]));
    const c = newStore();
    c.get("dm:a:b");
    expect(c.migrationStatus().deferred).toEqual([]);
    expect(c.migrationStatus().settled).toBe(true);
  });

  it("releases the hold when the `.corrupt-` row is repaired in place", () => {
    // The documented alternative to deleting the copy: fix the row into a valid
    // owner list. A row that parses as owners has nothing unreadable left in it.
    writeFileSync(LEDGER(), JSON.stringify({ version: 1, stems: { dm_a_b: "not-an-array" } }));
    writeFileSync(join(testDir, "dm_a_b.jsonl"), record("possibly shared", Date.parse("2026-02-01T00:00:00Z"), 1));
    const a = newStore();
    a.get("dm:a:b");
    expect(a.migrationStatus().deferred).toEqual(["dm:a:b"]);
    expect(ledgerCorruptFiles()).toHaveLength(1);

    const corrupt = join(testDir, ledgerCorruptFiles()[0]);
    writeFileSync(corrupt, JSON.stringify({ version: 1, stems: { dm_a_b: ["dm:a:b"] } }));
    const b = newStore();
    b.get("dm:a:b");
    expect(b.migrationStatus().deferred).toEqual([]);
    expect(b.migrationStatus().settled).toBe(true);
  });

  it("reads an empty owner as readable in the live ledger but not as a repair of a `.corrupt-` row", () => {
    // The two checks differ on purpose (pinned here, not unified): the live
    // ledger keeps `["", …]` as a good row, while a `.corrupt-` row repaired to
    // the same value still holds its stem.
    writeFileSync(LEDGER(), JSON.stringify({ version: 1, stems: { dm_a_b: "not-an-array", dm_c: ["", "dm:c"] } }));
    writeFileSync(join(testDir, "dm_a_b.jsonl"), record("possibly shared", Date.parse("2026-02-01T00:00:00Z"), 1));
    const a = newStore();
    a.get("dm:a:b");
    expect(ledgerCorruptFiles()).toHaveLength(1);
    expect(readLedger().stems).toEqual({ dm_c: ["", "dm:c"] });

    writeFileSync(join(testDir, ledgerCorruptFiles()[0]), JSON.stringify({ version: 1, stems: { dm_a_b: ["", "dm:a:b"] } }));
    const b = newStore();
    b.get("dm:a:b");
    expect(b.migrationStatus().deferred).toEqual(["dm:a:b"]);
  });

  it("refuses a partner it can still SEE rather than deferring on a `.corrupt-` copy", () => {
    // Ambiguity only ever grows, so an owner the registry still names settles the
    // question whatever a quarantined copy holds — and `shared` is the answer that
    // gets the mixed file out of the read paths, where `unknown` would only defer.
    writeFileSync(`${LEDGER()}.corrupt-20260201-000000`, "{truncated mid-wri");
    const store = newStore();
    store.setSdkSessionId(ALEX_UNDERSCORE, "sdk-underscore");
    const legacyPath = seedSharedLegacyFile();

    expect(store.get(ALEX_DOT).messages).toEqual([]);
    expect(existsSync(legacyPath)).toBe(true);
    expect(warningsMatching("filename collision")).toHaveLength(1);
    expect(warningsMatching("quarantined copy of the legacy transcript stem ledger")).toHaveLength(0);
    expect(store.migrationStatus().settled).toBe(true);
  });

  it("holds every stem the healed ledger has no row for when a `.corrupt-` copy is itself unparseable", () => {
    // A copy whose bytes nobody can parse (a crash mid-write, a mangled repair)
    // may name ANY stem, so only a stem the healed ledger still carries a row for
    // is provably not in it.
    writeFileSync(LEDGER(), JSON.stringify({ version: 1, stems: { dm_a_b: ["dm:a:b", "dm:a_b"] } }));
    writeFileSync(`${LEDGER()}.corrupt-20260201-000000`, "{truncated mid-wri");
    writeFileSync(join(testDir, "dm_a_b.jsonl"), record("mixed history", Date.parse("2026-02-01T00:00:00Z"), 1));
    const legacyPath = seedSharedLegacyFile();

    const store = newStore();
    // The stem WITH a row is decided on that row — here, refused as shared.
    expect(store.get("dm:a:b").messages).toEqual([]);
    expect(warningsMatching("filename collision")).toHaveLength(1);
    // The stem with no row is held: its partner may be in the unreadable copy, so
    // its legacy file is neither adopted nor touched.
    expect(store.get(ALEX_DOT).messages).toEqual([]);
    expect(readFileSync(legacyPath, "utf-8")).toContain("mixed history");
    expect(store.migrationStatus().deferred).toEqual([ALEX_DOT]);
    expect(warningsMatching("quarantined copy of the legacy transcript stem ledger")).toHaveLength(1);
  });
});
