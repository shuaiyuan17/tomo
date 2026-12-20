import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { SessionRegistryReadError, type SessionStore } from "../src/sessions/store.js";
import { claudeSessionIdsOf, hasParkedLinks, parkedLink } from "../src/sessions/store-support.js";
import { protectedSessionIds } from "../src/sessions/archive-image-strip.js";
import { parseRuntimeId, RUNTIME_IDS, type RuntimeId } from "../src/runtime/ids.js";
import type { SessionEntry, UsageBaseline } from "../src/sessions/types.js";
import { makeSessionStore } from "./helpers/session-store-fixtures.js";

// The registry with a second runtime: which reader answers for which runtime,
// and what a switch between runtimes keeps. Two things are pinned throughout:
// a registry whose links are all Claude is read and written in the format an
// older build uses (no new field appears in it), and no file an older build
// wrote needs rewriting.

const TEST_DIR = mkdtempSync(join(tmpdir(), "tomo-test-registry-runtime-links-"));
afterAll(() => rmSync(TEST_DIR, { recursive: true, force: true }));
const REGISTRY = join(TEST_DIR, "_sessions.json");
const BACKUP = `${REGISTRY}.bak`;
const SDK_DIR = join(TEST_DIR, "sdk-sessions");
const OWNER = "dm:alex";
/** A runtime this build does not know, as a newer build would have written it. */
const FOREIGN = "some-later-runtime";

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
const baselineFor = (sdkSessionId: string, totalCostUsd: number): UsageBaseline =>
  ({ sdkSessionId, totalCostUsd, tokens: { input: 1, output: 2, cacheRead: 3, cacheCreated: 4 }, models: {} });
const STATS = { costUsd: 0.5, inputTokens: 10, outputTokens: 20, cacheReadTokens: 30, cacheCreationTokens: 40, contextUsed: 1234, contextMax: 1_000_000 };

/** The owner's conversation on Claude, with everything a switch must keep. */
function ownerOnClaude(): SessionStore {
  const store = makeSessionStore(TEST_DIR);
  store.setSdkSessionId(OWNER, "sdk-aaa");
  store.setChatTitle(OWNER, "Alex");
  store.addParticipant(OWNER, "Alex", "u1");
  store.setReplyTarget(OWNER, { channelName: "telegram", chatId: "1" });
  store.updateStats(OWNER, STATS);
  store.setUsageBaseline(OWNER, baselineFor("sdk-aaa", 0.5));
  return store;
}

beforeEach(() => mkdirSync(SDK_DIR, { recursive: true }));
afterEach(() => {
  vi.restoreAllMocks();
  rmSync(TEST_DIR, { recursive: true, force: true });
});

describe("session registry: a registry whose links are all Claude", () => {
  it("knows the second runtime by name", () => {
    expect(RUNTIME_IDS).toEqual(["claude", "opencode"]);
    expect(parseRuntimeId("opencode")).toBe("opencode");
    expect(parseRuntimeId("OpenCode")).toBeUndefined();
  });

  it("answers every link question as it did when Claude was the only runtime", () => {
    const store = makeSessionStore(TEST_DIR);
    store.setSdkSessionId("telegram:1", "sdk-one");
    store.setSdkSessionId("telegram:2", "sdk-two");
    store.setSdkSessionId("telegram:2", "sdk-two-b"); // retires sdk-two
    store.setChatTitle("telegram:3", "stub only");
    store.setSdkSessionId(OWNER, "sdk-owner");
    store.setSdkSessionId("telegram:9", "sdk-nine");
    editRegistry((sessions) => { sessions.find((e) => e.channelKey === "telegram:9")!.runtime = FOREIGN; });
    const reader = makeSessionStore(TEST_DIR, { cleanup: false });

    // What getSdkSessionId answered when Claude was the only runtime, per key.
    const expected: Record<string, string | undefined> = {
      "telegram:1": "sdk-one", "telegram:2": "sdk-two-b", "telegram:3": undefined, [OWNER]: "sdk-owner", "telegram:9": undefined, "telegram:404": undefined,
    };
    for (const [key, id] of Object.entries(expected)) {
      expect(reader.getSdkSessionId(key), key).toBe(id);
      // The runtime-aware readers agree with it for every Claude link.
      expect(reader.getSessionLink(key), key).toEqual(id === undefined ? undefined : { runtime: "claude", id });
      expect(reader.hasSessionLink(key), key).toBe(id !== undefined);
    }
    expect(reader.listSdkSessionIds()).toEqual([["telegram:1", "sdk-one"], ["telegram:2", "sdk-two-b"], [OWNER, "sdk-owner"]]);
  });

  it("never gains a parked or runtime field, whichever mutator runs", () => {
    const store = ownerOnClaude();
    store.setSdkSessionId(OWNER, "sdk-bbb"); // a new id: the old entry is retired
    store.replaceSdkSessionId(OWNER, "sdk-bbb", "sdk-ccc");
    store.retireSdkSessionId(OWNER);
    store.setSdkSessionId(OWNER, "sdk-ddd");
    store.switchRuntimeLink(OWNER, "claude", 3, undefined, { sinceSeq: 1, untilSeq: 2 }); // already there: nothing moves
    store.settleHandoff(OWNER, { runtime: "claude", sinceSeq: 1, untilSeq: 2 }); // nothing owed: nothing written
    store.clearSdkSessionId(OWNER);
    for (const file of [REGISTRY, BACKUP]) {
      const text = readFileSync(file, "utf-8");
      expect(text).not.toContain("parked");
      expect(text).not.toContain("runtime");
      expect(text).not.toContain("handoff");
    }
  });

  it("is not rewritten by the readers, nor by a switch that moves nothing", () => {
    ownerOnClaude().setChatTitle("telegram:3", "stub only");
    // A start brings the backup up to date (the stub is not in it yet); from here nothing may write.
    const store = makeSessionStore(TEST_DIR);
    const before = { text: readFileSync(REGISTRY, "utf-8"), ino: statSync(REGISTRY).ino, bak: statSync(BACKUP).ino };

    expect(store.getSessionLink(OWNER)).toEqual({ runtime: "claude", id: "sdk-aaa" });
    expect(store.hasSessionLink(OWNER)).toBe(true);
    expect(store.getSdkSessionId(OWNER)).toBe("sdk-aaa");
    expect(store.listSdkSessionIds()).toEqual([[OWNER, "sdk-aaa"]]);
    expect(store.switchRuntimeLink(OWNER, "claude", 9)).toEqual({ runtime: "claude", id: "sdk-aaa", seenSeq: undefined });
    expect(store.switchRuntimeLink("telegram:404", "opencode", 9)).toEqual({ runtime: "opencode", id: undefined, seenSeq: undefined });
    // A stub has nothing to park, and nothing is parked for it.
    expect(store.switchRuntimeLink("telegram:3", "opencode", 9)).toEqual({ runtime: "opencode", id: undefined, seenSeq: undefined });

    // Every writer publishes by rename, so the same inode is the same file.
    expect(statSync(REGISTRY).ino).toBe(before.ino);
    expect(statSync(BACKUP).ino).toBe(before.bak);
    expect(readFileSync(REGISTRY, "utf-8")).toBe(before.text);
    expect(entryOn(REGISTRY, "telegram:404")).toBeUndefined();
  });

  it("saves a file from before the field byte for byte, apart from the change made", () => {
    ownerOnClaude();
    const before = readFileSync(REGISTRY, "utf-8");
    makeSessionStore(TEST_DIR).setChatTitle(OWNER, "Alex again");
    expect(readFileSync(REGISTRY, "utf-8")).toBe(before.replace('"Alex"', '"Alex again"'));
  });
});

describe("session registry: a link on the OpenCode runtime", () => {
  it("is not handed to a reader of Claude's files", () => {
    const store = makeSessionStore(TEST_DIR);
    store.setSdkSessionId(OWNER, "ses_1", undefined, "opencode");
    store.setSdkSessionId("telegram:1", "sdk-one");

    expect(entryOn(REGISTRY, OWNER)).toMatchObject({ sdkSessionId: "ses_1", runtime: "opencode" });
    // getSdkSessionId's callers build `<sdkSessionsDir>/<id>.jsonl` from it.
    expect(store.getSdkSessionId(OWNER)).toBeUndefined();
    expect(store.listSdkSessionIds()).toEqual([["telegram:1", "sdk-one"]]);
    expect(store.getSessionLink(OWNER)).toEqual({ runtime: "opencode", id: "ses_1" });
    // ...but no session of this build runs on it, so it is not a conversation the
    // next turn resumes: the router and the task service get the manager's answer.
    expect(store.hasSessionLink(OWNER)).toBe(false);
    expect(store.hasSessionLink("telegram:1")).toBe(true);
    // The entry itself is ours: metadata readers still see it.
    expect(store.getEntry(OWNER)?.sdkSessionId).toBe("ses_1");
  });

  it("answers no link at all for a runtime this build does not know", () => {
    const store = ownerOnClaude();
    editRegistry((sessions) => { sessions.find((e) => e.channelKey === OWNER)!.runtime = FOREIGN; });
    expect(store.getSessionLink(OWNER)).toBeUndefined();
    expect(store.hasSessionLink(OWNER)).toBe(false);
    expect(store.getSdkSessionId(OWNER)).toBeUndefined();
  });
});

describe("session registry: switching a conversation between runtimes", () => {
  it("parks the Claude link, runs on OpenCode, and comes back to the same Claude session", () => {
    const store = ownerOnClaude();
    const kept = { chatTitle: "Alex", participants: ["Alex"], participantIds: { u1: ["Alex"] }, replyTarget: { channelName: "telegram", chatId: "1" } };
    const stats = entryOn(REGISTRY, OWNER)!.stats;
    const createdAt = entryOn(REGISTRY, OWNER)!.createdAt;

    // To OpenCode for the first time: nothing parked for it, so a stub.
    expect(store.switchRuntimeLink(OWNER, "opencode", 7)).toEqual({ runtime: "opencode", id: undefined, seenSeq: undefined });
    let entry = entryOn(REGISTRY, OWNER)!;
    expect(entry).toMatchObject({ ...kept, sdkSessionId: "", stats, createdAt, parked: { claude: { id: "sdk-aaa", seenSeq: 7, usageBaseline: baselineFor("sdk-aaa", 0.5) } } });
    expect(entry).not.toHaveProperty("runtime");
    expect(entry).not.toHaveProperty("usageBaseline");
    expect(entriesOn(REGISTRY)).toHaveLength(1);
    expect(store.getSdkSessionId(OWNER)).toBeUndefined();
    expect(store.getUsageBaseline(OWNER)).toBeUndefined();
    expect(store.listSdkSessionIds()).toEqual([]);

    // The OpenCode session's first link fills the stub in place.
    store.setSdkSessionId(OWNER, "ses_1", undefined, "opencode");
    entry = entryOn(REGISTRY, OWNER)!;
    expect(entry).toMatchObject({ ...kept, sdkSessionId: "ses_1", runtime: "opencode", stats, createdAt, parked: { claude: { id: "sdk-aaa", seenSeq: 7 } } });
    expect(entriesOn(REGISTRY)).toHaveLength(1);
    expect(store.getSdkSessionId(OWNER)).toBeUndefined();
    expect(store.getSessionLink(OWNER)).toEqual({ runtime: "opencode", id: "ses_1" });

    // Back to Claude: the parked session, the seq it had seen, its baseline.
    expect(store.switchRuntimeLink(OWNER, "claude", 12)).toEqual({ runtime: "claude", id: "sdk-aaa", seenSeq: 7 });
    entry = entryOn(REGISTRY, OWNER)!;
    expect(entry).toMatchObject({ ...kept, sdkSessionId: "sdk-aaa", stats, createdAt, usageBaseline: baselineFor("sdk-aaa", 0.5), parked: { opencode: { id: "ses_1", seenSeq: 12 } } });
    expect(entry).not.toHaveProperty("runtime");
    expect((entry.parked as Record<string, unknown>).claude).toBeUndefined();
    expect(store.getSdkSessionId(OWNER)).toBe("sdk-aaa");
    expect(store.getUsageBaseline(OWNER)).toEqual(baselineFor("sdk-aaa", 0.5));
    expect(store.listSdkSessionIds()).toEqual([[OWNER, "sdk-aaa"]]);

    // And to OpenCode again: its parked session this time.
    expect(store.switchRuntimeLink(OWNER, "opencode", 20)).toEqual({ runtime: "opencode", id: "ses_1", seenSeq: 12 });
    entry = entryOn(REGISTRY, OWNER)!;
    expect(entry).toMatchObject({ sdkSessionId: "ses_1", runtime: "opencode", parked: { claude: { id: "sdk-aaa", seenSeq: 20 } } });
    expect(entriesOn(REGISTRY)).toHaveLength(1);
    // A second store (the CLI, the web process) reads the same thing.
    expect(makeSessionStore(TEST_DIR, { cleanup: false }).getSessionLink(OWNER)).toEqual({ runtime: "opencode", id: "ses_1" });
  });

  it("is a link change: the backup holds the parked link too", () => {
    const store = ownerOnClaude();
    store.switchRuntimeLink(OWNER, "opencode", 7);
    expect(entryOn(BACKUP, OWNER)).toMatchObject({ sdkSessionId: "", parked: { claude: { id: "sdk-aaa" } } });
    store.setSdkSessionId(OWNER, "ses_1", undefined, "opencode");
    store.switchRuntimeLink(OWNER, "claude", 9);
    expect(entryOn(BACKUP, OWNER)).toMatchObject({ sdkSessionId: "sdk-aaa", parked: { opencode: { id: "ses_1" } } });
  });

  it("seeds a backup that differs only in a parked link", () => {
    const store = ownerOnClaude();
    store.switchRuntimeLink(OWNER, "opencode", 7);
    store.setSdkSessionId(OWNER, "ses_1", undefined, "opencode");
    // A backup left behind by a process that died before writing it.
    const stale = JSON.parse(readFileSync(BACKUP, "utf-8")) as { sessions: RawEntry[] };
    (stale.sessions[0].parked as Record<string, { id: string }>).claude.id = "sdk-stale";
    writeFileSync(BACKUP, JSON.stringify(stale));

    makeSessionStore(TEST_DIR);

    expect(entryOn(BACKUP, OWNER)).toMatchObject({ parked: { claude: { id: "sdk-aaa" } } });
  });

  it("seeds a backup whose parked link is told from another seq", () => {
    const store = ownerOnClaude();
    store.switchRuntimeLink(OWNER, "opencode", 7, "ses_1");
    const stale = readFileSync(BACKUP, "utf-8");
    store.switchRuntimeLink(OWNER, "claude", 9);
    store.switchRuntimeLink(OWNER, "opencode", 20); // the same two ids as in `stale`, sdk-aaa parked at 20
    // The last backup write never happened.
    writeFileSync(BACKUP, stale);

    makeSessionStore(TEST_DIR);

    expect(entryOn(BACKUP, OWNER)).toMatchObject({ sdkSessionId: "ses_1", parked: { claude: { id: "sdk-aaa", seenSeq: 20 } } });
  });

  it("seeds a missing backup for a registry whose only link is a parked one", () => {
    const store = ownerOnClaude();
    store.switchRuntimeLink(OWNER, "opencode", 7);
    expect(entriesOn(REGISTRY).map((e) => e.sdkSessionId)).toEqual([""]);
    rmSync(BACKUP);

    makeSessionStore(TEST_DIR);

    expect(entryOn(BACKUP, OWNER)).toMatchObject({ sdkSessionId: "", parked: { claude: { id: "sdk-aaa" } } });
  });

  it("links a session that already exists in the same write, so the entry is never a stub with a parked link", () => {
    const store = ownerOnClaude();
    const saves: string[] = [];
    const registryIo = (store as unknown as { registryIo: { save: () => void } }).registryIo;
    const save = registryIo.save.bind(registryIo);
    vi.spyOn(registryIo, "save").mockImplementation(() => { save(); saves.push(String(entryOn(REGISTRY, OWNER)!.sdkSessionId)); });

    expect(store.switchRuntimeLink(OWNER, "opencode", 7, "ses_1")).toEqual({ runtime: "opencode", id: "ses_1", seenSeq: undefined });

    expect(saves).toEqual(["ses_1"]);
    expect(entryOn(REGISTRY, OWNER)).toMatchObject({
      sdkSessionId: "ses_1", runtime: "opencode", chatTitle: "Alex",
      usageBaseline: { sdkSessionId: "ses_1", totalCostUsd: 0 }, parked: { claude: { id: "sdk-aaa", seenSeq: 7 } },
    });
    expect(store.getSessionLink(OWNER)).toEqual({ runtime: "opencode", id: "ses_1" });
    // A parked session wins over a start id: it is the conversation to resume.
    expect(store.switchRuntimeLink(OWNER, "claude", 9, "sdk-other")).toEqual({ runtime: "claude", id: "sdk-aaa", seenSeq: 7 });
    // Already there, or no entry at all: nothing is linked by a switch.
    expect(store.switchRuntimeLink(OWNER, "claude", 9, "sdk-other")).toEqual({ runtime: "claude", id: "sdk-aaa", seenSeq: undefined });
    expect(store.switchRuntimeLink("telegram:404", "opencode", 1, "ses_9")).toEqual({ runtime: "opencode", id: undefined, seenSeq: undefined });
    expect(entryOn(REGISTRY, "telegram:404")).toBeUndefined();
    // A stub takes it in place.
    store.setChatTitle("telegram:3", "stub only");
    expect(store.switchRuntimeLink("telegram:3", "opencode", 1, "ses_3")).toEqual({ runtime: "opencode", id: "ses_3", seenSeq: undefined });
    expect(entryOn(REGISTRY, "telegram:3")).toMatchObject({ sdkSessionId: "ses_3", runtime: "opencode", chatTitle: "stub only" });
    expect(entryOn(REGISTRY, "telegram:3")).not.toHaveProperty("parked");
  });

  it("recovers parked links from the backup, and refuses a backup whose parked slot names no session", () => {
    const store = ownerOnClaude();
    store.switchRuntimeLink(OWNER, "opencode", 7, "ses_1");
    writeFileSync(REGISTRY, "");
    const recovered = makeSessionStore(TEST_DIR);
    expect(recovered.getSessionLink(OWNER)).toEqual({ runtime: "opencode", id: "ses_1" });
    expect(recovered.switchRuntimeLink(OWNER, "claude", 9)).toEqual({ runtime: "claude", id: "sdk-aaa", seenSeq: 7 });

    for (const damaged of [{ claude: { seenSeq: 9 } }, { opencode: { id: "" } }, { opencode: "ses_1" }, ["ses_1"], null]) {
      const backup = JSON.parse(readFileSync(BACKUP, "utf-8")) as { sessions: RawEntry[] };
      backup.sessions.find((e) => e.channelKey === OWNER)!.parked = damaged;
      writeFileSync(BACKUP, JSON.stringify(backup));
      writeFileSync(REGISTRY, "");
      writeFileSync(join(TEST_DIR, "dm_alex.jsonl"), "{}\n"); // history: an empty registry is not believable
      const refused = makeSessionStore(TEST_DIR);
      expect(() => refused.setSdkSessionId("telegram:9", "sdk-new"), JSON.stringify(damaged)).toThrow(SessionRegistryReadError);
      expect(readFileSync(REGISTRY, "utf-8")).toBe("");
    }
  });

  it("refuses, and changes nothing, while the registry cannot be read", () => {
    const store = ownerOnClaude();
    const good = readFileSync(REGISTRY, "utf-8");
    writeFileSync(REGISTRY, "{ not json");
    expect(() => store.switchRuntimeLink(OWNER, "opencode", 7)).toThrow(SessionRegistryReadError);
    expect(readFileSync(REGISTRY, "utf-8")).toBe("{ not json");
    writeFileSync(REGISTRY, good);
    expect(store.getSdkSessionId(OWNER)).toBe("sdk-aaa");
    expect(readFileSync(REGISTRY, "utf-8")).toBe(good);
  });

  it("leaves an entry on a runtime this build does not know as it is", () => {
    const store = ownerOnClaude();
    editRegistry((sessions) => {
      const entry = sessions.find((e) => e.channelKey === OWNER)!;
      entry.runtime = FOREIGN;
      entry.parked = { opencode: { id: "ses_old", seenSeq: 3 } };
    });
    const before = readFileSync(REGISTRY, "utf-8");
    expect(store.switchRuntimeLink(OWNER, "opencode", 7)).toEqual({ runtime: "opencode", id: undefined, seenSeq: undefined });
    expect(readFileSync(REGISTRY, "utf-8")).toBe(before);
  });

  it("carries a slot of a runtime it does not know through a switch", () => {
    const store = ownerOnClaude();
    const foreignSlot = { id: "x-1", seenSeq: 2, extra: { kept: true } };
    editRegistry((sessions) => { sessions.find((e) => e.channelKey === OWNER)!.parked = { [FOREIGN]: foreignSlot }; });
    store.switchRuntimeLink(OWNER, "opencode", 7);
    store.setSdkSessionId(OWNER, "ses_1", undefined, "opencode");
    store.switchRuntimeLink(OWNER, "claude", 8);
    expect(entryOn(REGISTRY, OWNER)!.parked).toEqual({ [FOREIGN]: foreignSlot, opencode: { id: "ses_1", seenSeq: 8, usageBaseline: expect.objectContaining({ sdkSessionId: "ses_1" }) as unknown } });
  });

  it("takes up a parked link from a stub, and reads a malformed slot as no link", () => {
    const store = makeSessionStore(TEST_DIR);
    store.setChatTitle(OWNER, "Alex");
    editRegistry((sessions) => { sessions.find((e) => e.channelKey === OWNER)!.parked = { claude: { id: "sdk-parked", seenSeq: "4" }, opencode: { seenSeq: 1 } }; });
    // No session id in the OpenCode slot: nothing to resume there.
    expect(store.switchRuntimeLink(OWNER, "opencode", 1)).toEqual({ runtime: "opencode", id: undefined, seenSeq: undefined });
    // A seq that is not a number reads as 0: everything is told again.
    expect(store.switchRuntimeLink(OWNER, "claude", 1)).toEqual({ runtime: "claude", id: "sdk-parked", seenSeq: 0 });
    expect(store.getSdkSessionId(OWNER)).toBe("sdk-parked");
  });

  it("drops a parked baseline that was measured on another session", () => {
    const entry = { sdkSessionId: "", parked: { claude: { id: "sdk-a", seenSeq: 1, usageBaseline: baselineFor("sdk-other", 9) } } } as unknown as SessionEntry;
    expect(parkedLink(entry, "claude")).toEqual({ id: "sdk-a", seenSeq: 1 });
    expect(parkedLink(entry, "opencode")).toBeUndefined();
    expect(parkedLink({ sdkSessionId: "" } as SessionEntry, "claude")).toBeUndefined();
    expect(parkedLink({ sdkSessionId: "", parked: [] } as unknown as SessionEntry, "claude")).toBeUndefined();
  });
});

describe("session registry: what the other mutators do with a parked link", () => {
  /** The owner on OpenCode (`ses_1`), with the Claude session `sdk-aaa` parked. */
  function ownerOnOpencode(): SessionStore {
    const store = ownerOnClaude();
    store.switchRuntimeLink(OWNER, "opencode", 7);
    store.setSdkSessionId(OWNER, "ses_1", undefined, "opencode");
    return store;
  }
  const parkedClaude = { claude: { id: "sdk-aaa", seenSeq: 7 } };

  it("keeps it with the key when the same runtime's session gets a new id", () => {
    const store = ownerOnOpencode();
    store.setSdkSessionId(OWNER, "ses_2", undefined, "opencode");
    expect(entryOn(REGISTRY, OWNER)).toMatchObject({ sdkSessionId: "ses_2", runtime: "opencode", parked: parkedClaude });
    expect(entryOn(REGISTRY, OWNER, false)).toMatchObject({ sdkSessionId: "ses_1", runtime: "opencode" });
    expect(entryOn(REGISTRY, OWNER, false)).not.toHaveProperty("parked");
  });

  it("moves it to the new id in one write: a failed save leaves it where it was", () => {
    const store = ownerOnOpencode();
    const before = readFileSync(REGISTRY, "utf-8");
    const internals = (store as unknown as { registryIo: { save: () => void } }).registryIo;
    const save = internals.save.bind(internals);
    let saves = 0;
    const spy = vi.spyOn(internals, "save").mockImplementation(() => { saves++; throw new Error("ENOSPC"); });
    expect(() => store.setSdkSessionId(OWNER, "ses_2", undefined, "opencode")).toThrow("ENOSPC");
    // Nothing reached the disk, and memory was dropped for what the disk holds.
    expect(saves).toBe(1);
    expect(readFileSync(REGISTRY, "utf-8")).toBe(before);
    expect(store.getSessionLink(OWNER)).toEqual({ runtime: "opencode", id: "ses_1" });

    spy.mockImplementation(() => { saves++; save(); });
    store.setSdkSessionId(OWNER, "ses_2", undefined, "opencode");
    expect(saves).toBe(2);
    expect(entryOn(REGISTRY, OWNER)).toMatchObject({ sdkSessionId: "ses_2", parked: parkedClaude });
    expect(store.switchRuntimeLink(OWNER, "claude", 9)).toEqual({ runtime: "claude", id: "sdk-aaa", seenSeq: 7 });
  });

  it("does not keep a link change in memory when its save fails, also while a bookkeeping change waits to be saved", () => {
    const store = ownerOnOpencode();
    const internals = (store as unknown as { registryIo: { save: () => void } }).registryIo;
    const save = internals.save.bind(internals);
    let failing = true;
    vi.spyOn(internals, "save").mockImplementation(() => { if (failing) throw new Error("ENOSPC"); save(); });
    // A bookkeeping change that could not be saved is held in memory for the next save.
    store.setChatTitle(OWNER, "Alex, held");
    expect(entryOn(REGISTRY, OWNER)).toMatchObject({ chatTitle: "Alex" });

    expect(() => store.setSdkSessionId(OWNER, "ses_2", undefined, "opencode")).toThrow("ENOSPC");
    expect(() => store.switchRuntimeLink(OWNER, "claude", 9)).toThrow("ENOSPC");
    expect(store.getSessionLink(OWNER)).toEqual({ runtime: "opencode", id: "ses_1" });

    // The next save that works publishes the held title, and neither refused link change.
    failing = false;
    store.addParticipant(OWNER, "Blake");
    expect(entriesOn(REGISTRY)).toHaveLength(1);
    expect(entryOn(REGISTRY, OWNER)).toMatchObject({ sdkSessionId: "ses_1", runtime: "opencode", chatTitle: "Alex, held", parked: parkedClaude });
  });

  it("keeps it with the key across a rewind and a retired chain", () => {
    const store = ownerOnOpencode();
    store.switchRuntimeLink(OWNER, "claude", 9);
    const parkedOpencode = { opencode: { id: "ses_1", seenSeq: 9 } };

    store.replaceSdkSessionId(OWNER, "sdk-aaa", "sdk-fork");
    expect(entryOn(REGISTRY, OWNER)).toMatchObject({ sdkSessionId: "sdk-fork", parked: parkedOpencode });
    expect(entryOn(REGISTRY, OWNER, false)).not.toHaveProperty("parked");

    expect(store.retireSdkSessionId(OWNER)).toBe("sdk-fork");
    expect(entryOn(REGISTRY, OWNER)).toMatchObject({ sdkSessionId: "", parked: parkedOpencode });
    for (const retired of entriesOn(REGISTRY).filter((e) => e.unlinkedAt !== null)) expect(retired).not.toHaveProperty("parked");
    expect(store.switchRuntimeLink(OWNER, "opencode", 11)).toEqual({ runtime: "opencode", id: "ses_1", seenSeq: 9 });
  });

  it("retires it with the entry on /new, also when the entry is a stub that only holds a parked link", () => {
    const store = ownerOnClaude();
    store.switchRuntimeLink(OWNER, "opencode", 7); // a stub now, with sdk-aaa parked
    store.clearSdkSessionId(OWNER);
    // A plain stub is removed outright; this one still names a session whose
    // file has to be cleaned up when it expires.
    expect(entryOn(REGISTRY, OWNER)).toBeUndefined();
    expect(entryOn(REGISTRY, OWNER, false)).toMatchObject({ sdkSessionId: "", parked: parkedClaude });
    expect(entryOn(REGISTRY, OWNER, false)!.expiresAt).toBeGreaterThan(Date.now());
  });

  it("retires the whole entry when another runtime's session is linked without a switch", () => {
    const store = ownerOnOpencode();
    store.setSdkSessionId(OWNER, "sdk-new"); // Claude, with no switchRuntimeLink first
    expect(entryOn(REGISTRY, OWNER)).toMatchObject({ sdkSessionId: "sdk-new" });
    expect(entryOn(REGISTRY, OWNER)).not.toHaveProperty("parked");
    expect(entryOn(REGISTRY, OWNER, false)).toMatchObject({ sdkSessionId: "ses_1", runtime: "opencode", parked: parkedClaude });
  });

  it("does not fold a stub that holds a parked link under a re-keyed session", () => {
    const store = ownerOnClaude();
    store.switchRuntimeLink(OWNER, "opencode", 7);
    store.setSdkSessionId("telegram:1", "sdk-legacy");
    expect(() => store.migrateSessionKey("telegram:1", OWNER)).toThrow(/already has a linked session/);
    expect(entryOn(REGISTRY, OWNER)).toMatchObject({ parked: parkedClaude });
  });
});

describe("session registry: a parked Claude session's files are in use", () => {
  const sdkFile = (id: string): string => join(SDK_DIR, `${id}.jsonl`);
  const touch = (...ids: string[]): void => { for (const id of ids) writeFileSync(sdkFile(id), "{}\n"); };
  const expire = (match: (e: RawEntry) => boolean): void => editRegistry((sessions) => {
    for (const e of sessions.filter(match)) { e.unlinkedAt = 1; e.expiresAt = 1; }
  });

  it("names every Claude id an entry holds, linked or parked", () => {
    const on = (entry: Record<string, unknown>) => claudeSessionIdsOf(entry as unknown as SessionEntry);
    expect(on({ sdkSessionId: "sdk-a" })).toEqual(["sdk-a"]);
    expect(on({ sdkSessionId: "" })).toEqual([]);
    expect(on({ sdkSessionId: "ses_1", runtime: "opencode" })).toEqual([]);
    expect(on({ sdkSessionId: "ses_1", runtime: "opencode", parked: { claude: { id: "sdk-a", seenSeq: 1 } } })).toEqual(["sdk-a"]);
    expect(on({ sdkSessionId: "sdk-a", parked: { opencode: { id: "ses_1", seenSeq: 1 } } })).toEqual(["sdk-a"]);
    expect(on({ sdkSessionId: "x", runtime: FOREIGN, parked: { claude: { id: "sdk-a", seenSeq: 1 } } })).toEqual(["sdk-a"]);
    expect(hasParkedLinks({ sdkSessionId: "", parked: {} } as SessionEntry)).toBe(false);
    expect(hasParkedLinks({ sdkSessionId: "", parked: { [FOREIGN]: {} } } as unknown as SessionEntry)).toBe(true);
  });

  it("deletes a parked Claude file only when its entry expires", () => {
    const store = ownerOnClaude();
    store.switchRuntimeLink(OWNER, "opencode", 7); // a stub with sdk-aaa parked, no OpenCode session
    touch("sdk-aaa");

    makeSessionStore(TEST_DIR); // a start: the sweep runs, the entry is live
    expect(existsSync(sdkFile("sdk-aaa"))).toBe(true);

    expire((e) => e.channelKey === OWNER);
    makeSessionStore(TEST_DIR);
    expect(entriesOn(REGISTRY)).toEqual([]);
    expect(existsSync(sdkFile("sdk-aaa"))).toBe(false);
  });

  it.each<[string, (store: SessionStore) => void, string[]]>([
    ["as its link, with a Claude session parked", (store) => { store.switchRuntimeLink(OWNER, "opencode", 7, "ses_1"); }, ["sdk-aaa", "ses_1"]],
    ["parked, under a Claude link", (store) => { store.switchRuntimeLink(OWNER, "opencode", 7, "ses_1"); store.switchRuntimeLink(OWNER, "claude", 9); }, ["sdk-aaa"]],
    ["as its link, with nothing parked", (store) => { store.clearSdkSessionId(OWNER); store.setSdkSessionId(OWNER, "ses_1", undefined, "opencode"); }, ["ses_1"]],
    ["of a runtime it does not know, parked under a Claude link", () => { editRegistry((sessions) => { sessions[0].parked = { [FOREIGN]: { id: "x-1", seenSeq: 1 } }; }); }, ["sdk-aaa"]],
  ])("never expires an entry that holds a session it cannot run %s, nor deletes its files", (_label, arrange, files) => {
    // No runtime of this build can delete an OpenCode session, so the entry
    // that names it is kept (see cleanupExpiredLocked).
    const store = ownerOnClaude();
    arrange(store);
    // A file that happens to carry the OpenCode id is not taken for its session either.
    touch("sdk-aaa", ...files);
    expire((e) => e.channelKey === OWNER && e.sdkSessionId !== "sdk-aaa" || hasParkedLinks(e as unknown as SessionEntry) || e.runtime === "opencode");
    const before = entriesOn(REGISTRY).filter((e) => e.runtime === "opencode" || hasParkedLinks(e as unknown as SessionEntry));
    expect(before).toHaveLength(1);
    expect(before[0].expiresAt).toBe(1);

    makeSessionStore(TEST_DIR);
    makeSessionStore(TEST_DIR);

    expect(entriesOn(REGISTRY)).toContainEqual(before[0]);
    for (const id of files) expect(existsSync(sdkFile(id)), id).toBe(true);
  });

  it("as the build rolled back to: starts a new Claude session over a later build's OpenCode link, and keeps that entry for good", () => {
    // A later build put the owner on OpenCode, with the Claude session parked.
    const store = ownerOnClaude();
    store.switchRuntimeLink(OWNER, "opencode", 7, "ses_1");
    touch("sdk-aaa");
    const here = makeSessionStore(TEST_DIR);
    // Every "is this key linked" question gets one answer: no.
    expect(here.getSdkSessionId(OWNER)).toBeUndefined();
    expect(here.hasSessionLink(OWNER)).toBe(false);
    expect(here.listSdkSessionIds()).toEqual([]);
    // What is there is still told truthfully to who asks for the link itself.
    expect(here.getSessionLink(OWNER)).toEqual({ runtime: "opencode", id: "ses_1" });

    // The next turn: the manager found nothing to resume and links a new Claude session.
    here.setSdkSessionId(OWNER, "sdk-new");
    expect(here.getSdkSessionId(OWNER)).toBe("sdk-new");
    expect(here.hasSessionLink(OWNER)).toBe(true);
    const retired = entryOn(REGISTRY, OWNER, false)!;
    expect(retired).toMatchObject({ sdkSessionId: "ses_1", runtime: "opencode", parked: { claude: { id: "sdk-aaa", seenSeq: 7 } } });

    // Thirty days on, and at every start after: still there, file and all.
    expire((e) => e.sdkSessionId === "ses_1");
    makeSessionStore(TEST_DIR);
    expect(entryOn(REGISTRY, OWNER, false)).toMatchObject({ sdkSessionId: "ses_1", runtime: "opencode", parked: { claude: { id: "sdk-aaa" } } });
    expect(existsSync(sdkFile("sdk-aaa"))).toBe(true);
    expect(makeSessionStore(TEST_DIR).getSdkSessionId(OWNER)).toBe("sdk-new");
  });

  it("keeps a file an expired entry names while another entry has it parked", () => {
    const store = ownerOnClaude();
    store.switchRuntimeLink(OWNER, "opencode", 7);
    touch("sdk-aaa");
    // An expired entry of another key naming the same session (as a re-key leaves).
    editRegistry((sessions) => {
      sessions.push({ ...structuredClone(sessions[0]), channelKey: "telegram:1", sdkSessionId: "sdk-aaa", parked: undefined, unlinkedAt: 1, expiresAt: 1 });
    });

    makeSessionStore(TEST_DIR);

    expect(entriesOn(REGISTRY).map((e) => e.channelKey)).toEqual([OWNER]);
    expect(existsSync(sdkFile("sdk-aaa"))).toBe(true);
  });

  it("protects a parked session's archive from the image strip, until its entry expires", () => {
    const now = 1_000_000;
    const parked = { claude: { id: "sdk-parked", seenSeq: 1 }, [FOREIGN]: { id: "x-9" }, broken: "nope", empty: { id: "" } };
    expect(protectedSessionIds([{ sdkSessionId: "ses_1", unlinkedAt: null, expiresAt: null, parked }], now)).toEqual(new Set(["ses_1", "sdk-parked", "x-9"]));
    expect(protectedSessionIds([{ sdkSessionId: "", unlinkedAt: null, expiresAt: null, parked }], now)).toEqual(new Set(["sdk-parked", "x-9"]));
    expect(protectedSessionIds([{ sdkSessionId: "ses_1", unlinkedAt: 5, expiresAt: now + 1, parked }], now)).toEqual(new Set(["ses_1", "sdk-parked", "x-9"]));
    expect(protectedSessionIds([{ sdkSessionId: "sdk-a", unlinkedAt: 5, expiresAt: now - 1, parked: { claude: { id: "sdk-parked", seenSeq: 1 } } }], now)).toEqual(new Set());
    // An expired entry cleanup keeps (it holds a session this build cannot run) still protects what it names.
    expect(protectedSessionIds([{ sdkSessionId: "ses_1", runtime: "opencode", unlinkedAt: 5, expiresAt: now - 1, parked: { claude: { id: "sdk-parked", seenSeq: 1 } } }], now)).toEqual(new Set(["ses_1", "sdk-parked"]));
    expect(protectedSessionIds([{ sdkSessionId: "sdk-a", unlinkedAt: 5, expiresAt: now - 1, parked: { opencode: { id: "ses_1" } } }], now)).toEqual(new Set(["sdk-a", "ses_1"]));
    expect(protectedSessionIds([{ sdkSessionId: "sdk-a", unlinkedAt: 5, expiresAt: now - 1, parked: { [FOREIGN]: { id: "x-9" } } }], now)).toEqual(new Set(["sdk-a", "x-9"]));
    expect(protectedSessionIds([{ sdkSessionId: "x-1", runtime: FOREIGN, unlinkedAt: 5, expiresAt: now - 1 }], now)).toEqual(new Set(["x-1"]));
    // Only an absent runtime means Claude (entryRuntime): cleanup keeps a null one, so the strip protects it.
    expect(protectedSessionIds([{ sdkSessionId: "x-1", runtime: null, unlinkedAt: 5, expiresAt: now - 1, parked: { claude: { id: "sdk-parked", seenSeq: 1 } } }], now)).toEqual(new Set(["x-1", "sdk-parked"]));
    expect(protectedSessionIds([{ sdkSessionId: "sdk-a", unlinkedAt: 5, expiresAt: now - 1 }], now)).toEqual(new Set());
    // No parked field: only the entry's own active link is protected.
    expect(protectedSessionIds([{ sdkSessionId: "sdk-a", unlinkedAt: null, expiresAt: null }, { sdkSessionId: "", unlinkedAt: null, expiresAt: null }], now)).toEqual(new Set(["sdk-a"]));
  });
});

describe("session registry: a file this build wrote, read by the build before it", () => {
  // The build before this one knows only "claude" and has no `parked` code.
  // Its reader (src/sessions/AGENTS.md, "An entry's `runtime`") treats a
  // runtime it does not know as not its own: the key reads as unlinked, the
  // entry is kept verbatim and never expired. The first two tests pin the
  // facts of the file that behaviour rests on. The others reproduce, as edits,
  // what that build's own SessionStore leaves behind on files this build
  // wrote: its code is not in this tree to run.
  const knownToOlderBuild = (raw: unknown): raw is RuntimeId => raw === undefined || raw === "claude";
  const sdkFile = (id: string): string => join(SDK_DIR, `${id}.jsonl`);

  it("sees an OpenCode link as foreign, and never a Claude id it could resume by mistake", () => {
    const store = ownerOnClaude();
    store.switchRuntimeLink(OWNER, "opencode", 7, "ses_1");
    const entry = entryOn(REGISTRY, OWNER)!;
    // Foreign to it: not resumed, not expired, kept.
    expect(knownToOlderBuild(entry.runtime)).toBe(false);
    // The Claude id is only under a field it does not read.
    expect(entry.sdkSessionId).toBe("ses_1");
    expect(JSON.stringify({ ...entry, parked: undefined })).not.toContain("sdk-aaa");
    // What its backup check requires of every entry is all there.
    expect(entry).toMatchObject({ channelKey: OWNER, unlinkedAt: null, expiresAt: null });
  });

  it("sees a session switched back to Claude as the plain Claude link it is", () => {
    const store = ownerOnClaude();
    store.switchRuntimeLink(OWNER, "opencode", 7, "ses_1");
    store.switchRuntimeLink(OWNER, "claude", 9);
    const entry = entryOn(REGISTRY, OWNER)!;
    expect(knownToOlderBuild(entry.runtime)).toBe(true);
    expect(entry).toMatchObject({ sdkSessionId: "sdk-aaa", unlinkedAt: null, usageBaseline: { sdkSessionId: "sdk-aaa" } });
  });

  it("takes back what the older build did to an OpenCode link: a fresh Claude entry, the old one retired whole", () => {
    const store = ownerOnClaude();
    store.switchRuntimeLink(OWNER, "opencode", 7, "ses_1");
    // The older build's first turn: setSdkSessionId, which unlinks the entry
    // it could not resume and links a new one.
    editRegistry((sessions) => {
      const foreign = sessions.find((e) => e.channelKey === OWNER)!;
      foreign.unlinkedAt = Date.now();
      foreign.expiresAt = Date.now() + 30 * 24 * 3600 * 1000;
      delete foreign.usageBaseline;
      sessions.push({ sdkSessionId: "sdk-rollback", channelKey: OWNER, createdAt: 1, lastActiveAt: 1, unlinkedAt: null, expiresAt: null, stats: {} });
    });
    writeFileSync(sdkFile("sdk-aaa"), "{}\n");

    const again = makeSessionStore(TEST_DIR);

    expect(again.getSdkSessionId(OWNER)).toBe("sdk-rollback");
    expect(again.getSessionLink(OWNER)).toEqual({ runtime: "claude", id: "sdk-rollback" });
    // The retired entry and the parked session's file wait out the TTL.
    expect(entryOn(REGISTRY, OWNER, false)).toMatchObject({ sdkSessionId: "ses_1", runtime: "opencode", parked: { claude: { id: "sdk-aaa" } } });
    expect(existsSync(sdkFile("sdk-aaa"))).toBe(true);
    // Nothing is parked for the new entry: OpenCode starts a new session.
    expect(again.switchRuntimeLink(OWNER, "opencode", 30)).toEqual({ runtime: "opencode", id: undefined, seenSeq: undefined });
  });

  it("retires, and does not drop, a parked Claude session the older build linked a new one over", () => {
    const store = ownerOnClaude();
    store.switchRuntimeLink(OWNER, "opencode", 7); // no start id: a stub with sdk-aaa parked
    // The older build takes the stub for an empty one and fills it in place;
    // the field it does not know stays where it was.
    editRegistry((sessions) => { sessions.find((e) => e.channelKey === OWNER)!.sdkSessionId = "sdk-rollback"; });
    for (const id of ["sdk-aaa", "sdk-rollback"]) writeFileSync(sdkFile(id), "{}\n");
    const again = makeSessionStore(TEST_DIR);
    expect(again.getSdkSessionId(OWNER)).toBe("sdk-rollback");

    expect(again.switchRuntimeLink(OWNER, "opencode", 15, "ses_1")).toEqual({ runtime: "opencode", id: "ses_1", seenSeq: undefined });

    // The conversation the key ran on last is the one parked.
    expect(entryOn(REGISTRY, OWNER)).toMatchObject({ sdkSessionId: "ses_1", runtime: "opencode", chatTitle: "Alex", parked: { claude: { id: "sdk-rollback", seenSeq: 15 } } });
    // The other is an unlinked entry of its own, so its file expires like any replaced link's.
    const retired = entryOn(REGISTRY, OWNER, false)!;
    expect(retired).toMatchObject({ sdkSessionId: "sdk-aaa", channelKey: OWNER });
    expect(retired).not.toHaveProperty("runtime");
    expect(retired.expiresAt).toBeGreaterThan(Date.now());
    makeSessionStore(TEST_DIR);
    expect(existsSync(sdkFile("sdk-aaa"))).toBe(true);
    editRegistry((sessions) => { const e = sessions.find((x) => x.sdkSessionId === "sdk-aaa")!; e.unlinkedAt = 1; e.expiresAt = 1; });
    makeSessionStore(TEST_DIR);
    expect(existsSync(sdkFile("sdk-aaa"))).toBe(false);
    expect(existsSync(sdkFile("sdk-rollback"))).toBe(true);
  });

  it("keeps both files of such an entry while it stands", () => {
    const entry = { sdkSessionId: "sdk-rollback", parked: { claude: { id: "sdk-aaa", seenSeq: 7 } } } as unknown as SessionEntry;
    expect(claudeSessionIdsOf(entry)).toEqual(["sdk-rollback", "sdk-aaa"]);
  });
});

describe("session registry: the hand-off owed after a switch", () => {
  it("is recorded with the switch, in the same write, and names the runtime switched to", () => {
    const store = ownerOnClaude();
    store.switchRuntimeLink(OWNER, "opencode", 7, "ses_1", { sinceSeq: 2, untilSeq: 7 });
    expect(store.owedHandoff(OWNER)).toEqual({ runtime: "opencode", sinceSeq: 2, untilSeq: 7, at: expect.any(Number) });
    expect(entryOn(REGISTRY, OWNER)!.handoff).toEqual({ runtime: "opencode", sinceSeq: 2, untilSeq: 7, at: expect.any(Number) });
    // A new store, as after a restart, reads it back.
    expect(makeSessionStore(TEST_DIR).owedHandoff(OWNER)).toEqual({ runtime: "opencode", sinceSeq: 2, untilSeq: 7, at: expect.any(Number) });
  });

  it("is replaced or removed by every later move, and settled only when it is the one told", () => {
    const store = ownerOnClaude();
    store.switchRuntimeLink(OWNER, "opencode", 7, "ses_1", { sinceSeq: 2, untilSeq: 7 });
    store.settleHandoff(OWNER, { runtime: "opencode", sinceSeq: 2, untilSeq: 6 });
    expect(store.owedHandoff(OWNER)).toBeDefined();
    store.switchRuntimeLink(OWNER, "claude", 9, undefined, { sinceSeq: 7, untilSeq: 9 });
    expect(store.owedHandoff(OWNER)).toEqual({ runtime: "claude", sinceSeq: 7, untilSeq: 9, at: expect.any(Number) });
    expect(store.parkedSeenSeq(OWNER, "opencode")).toBe(9);
    store.settleHandoff(OWNER, { runtime: "claude", sinceSeq: 7, untilSeq: 9 });
    expect(store.owedHandoff(OWNER)).toBeUndefined();
    expect(entryOn(REGISTRY, OWNER)).not.toHaveProperty("handoff");
    store.switchRuntimeLink(OWNER, "opencode", 12, undefined, { sinceSeq: 9, untilSeq: 12 });
    store.switchRuntimeLink(OWNER, "claude", 13);
    expect(store.owedHandoff(OWNER)).toBeUndefined();
  });

  it("is not recorded when nothing moves, or when a key's first link is made", () => {
    const store = ownerOnClaude();
    store.switchRuntimeLink(OWNER, "claude", 3, undefined, { sinceSeq: 1, untilSeq: 2 });
    expect(store.owedHandoff(OWNER)).toBeUndefined();
    store.ensureEntry("dm:other");
    store.switchRuntimeLink("dm:other", "opencode", 3, "ses_9", { sinceSeq: 1, untilSeq: 2 });
    expect(store.owedHandoff("dm:other")).toBeUndefined();
  });

  it("stays with the key when the same runtime's session gets a new id, and goes with the entry /new retires", () => {
    const store = ownerOnClaude();
    store.switchRuntimeLink(OWNER, "opencode", 7, "ses_1");
    store.switchRuntimeLink(OWNER, "claude", 9, undefined, { sinceSeq: 7, untilSeq: 9 });
    store.setSdkSessionId(OWNER, "sdk-new");
    expect(store.owedHandoff(OWNER)).toEqual({ runtime: "claude", sinceSeq: 7, untilSeq: 9, at: expect.any(Number) });
    expect(entriesOn(REGISTRY).filter((e) => e.channelKey === OWNER && e.unlinkedAt !== null).every((e) => !("handoff" in e))).toBe(true);
    store.clearSdkSessionId(OWNER);
    expect(store.owedHandoff(OWNER)).toBeUndefined();
  });

  it("reads a malformed one as none", () => {
    const store = ownerOnClaude();
    store.switchRuntimeLink(OWNER, "opencode", 7, "ses_1", { sinceSeq: 2, untilSeq: 7 });
    for (const bad of [{ runtime: FOREIGN, sinceSeq: 1, untilSeq: 2 }, { runtime: "opencode", sinceSeq: "1", untilSeq: 2 }, "x", null]) {
      editRegistry((sessions) => { sessions.find((e) => e.channelKey === OWNER && e.unlinkedAt === null)!.handoff = bad; });
      expect(makeSessionStore(TEST_DIR).owedHandoff(OWNER)).toBeUndefined();
    }
  });

  it("records the input of the switching turn as not told, and when it was recorded; a malformed one is left out", () => {
    const store = ownerOnClaude();
    const before = Date.now();
    store.switchRuntimeLink(OWNER, "opencode", 7, "ses_1", { sinceSeq: 2, untilSeq: 9, skip: [8, 9] });
    const owed = makeSessionStore(TEST_DIR).owedHandoff(OWNER)!;
    expect(owed).toMatchObject({ runtime: "opencode", sinceSeq: 2, untilSeq: 9, skip: [8, 9] });
    expect(owed.at).toBeGreaterThanOrEqual(before);
    editRegistry((sessions) => { const h = sessions.find((e) => e.channelKey === OWNER && e.unlinkedAt === null)!.handoff as Record<string, unknown>; h.skip = [8, "9", null]; h.at = "soon"; });
    expect(makeSessionStore(TEST_DIR).owedHandoff(OWNER)).toEqual({ runtime: "opencode", sinceSeq: 2, untilSeq: 9, skip: [8] });
  });

  it("adds the switching turn's input as not told once it reached the session, only to the hand-off it was recorded with", () => {
    const store = ownerOnClaude();
    store.switchRuntimeLink(OWNER, "opencode", 7, "ses_1", { sinceSeq: 2, untilSeq: 9 });
    const owed = store.owedHandoff(OWNER)!;
    expect(owed).not.toHaveProperty("skip");
    store.skipHandoffInput(OWNER, { ...owed, untilSeq: 8 }, [9]);
    expect(store.owedHandoff(OWNER)).not.toHaveProperty("skip");
    store.skipHandoffInput(OWNER, owed, [9]);
    expect(makeSessionStore(TEST_DIR).owedHandoff(OWNER)).toMatchObject({ runtime: "opencode", sinceSeq: 2, untilSeq: 9, skip: [9] });
  });
});

describe("session registry: where the conversation began (/new with the OpenCode runtime on)", () => {
  const say = (store: SessionStore, text: string): number => {
    const record = { role: "user" as const, content: text, channel: "telegram", timestamp: Date.now() };
    store.append(OWNER, record);
    return (record as { seq?: number }).seq!;
  };

  it("is the transcript's last seq at /new, on a stub when /new left no entry, and the next link keeps it", () => {
    const store = ownerOnClaude();
    say(store, "one");
    const last = say(store, "two");
    expect(store.conversationStartSeq(OWNER)).toBeUndefined();
    store.clearSdkSessionId(OWNER);
    store.markConversationStart(OWNER);
    expect(entryOn(REGISTRY, OWNER)).toMatchObject({ sdkSessionId: "", startSeq: last });
    expect(store.conversationStartSeq(OWNER)).toBe(last);
    store.setSdkSessionId(OWNER, "sdk-next");
    expect(entryOn(REGISTRY, OWNER)).toMatchObject({ sdkSessionId: "sdk-next", startSeq: last });
    // A second /new moves it on.
    const later = say(store, "three");
    store.clearSdkSessionId(OWNER);
    store.markConversationStart(OWNER);
    expect(makeSessionStore(TEST_DIR).conversationStartSeq(OWNER)).toBe(later);
  });

  it("stays with the conversation through every write that moves it to a new entry, and outlives the retired entries", () => {
    const store = ownerOnClaude();
    const start = say(store, "one");
    store.clearSdkSessionId(OWNER);
    store.markConversationStart(OWNER);
    store.setSdkSessionId(OWNER, "sdk-b");
    // A replaced link (a Claude conversation that was gone): not a new conversation.
    store.setSdkSessionId(OWNER, "sdk-c");
    expect(entryOn(REGISTRY, OWNER)).toMatchObject({ sdkSessionId: "sdk-c", startSeq: start });
    // Retired keeping its metadata.
    store.retireSdkSessionId(OWNER);
    expect(entryOn(REGISTRY, OWNER)).toMatchObject({ sdkSessionId: "", startSeq: start });
    store.setSdkSessionId(OWNER, "sdk-d");
    // A switch, and the same runtime's new id on a key with a parked link.
    store.switchRuntimeLink(OWNER, "opencode", 1, "ses_1");
    store.setSdkSessionId(OWNER, "ses_2", undefined, "opencode");
    expect(entryOn(REGISTRY, OWNER)).toMatchObject({ sdkSessionId: "ses_2", startSeq: start });
    // Cleared by something else than /new, and linked again.
    store.clearSdkSessionId(OWNER);
    store.setSdkSessionId(OWNER, "sdk-e");
    expect(entryOn(REGISTRY, OWNER)).toMatchObject({ sdkSessionId: "sdk-e", startSeq: start });
    // Cleared, and a stub made for the reply target before the next link fills it in.
    store.clearSdkSessionId(OWNER);
    store.setReplyTarget(OWNER, { channelName: "telegram", chatId: "2" });
    store.setSdkSessionId(OWNER, "sdk-f");
    expect(entryOn(REGISTRY, OWNER)).toMatchObject({ sdkSessionId: "sdk-f", startSeq: start });
    // Every retired entry gone (expired): the active one still holds it.
    editRegistry((sessions) => { for (let i = sessions.length - 1; i >= 0; i--) if (sessions[i]!.unlinkedAt !== null) sessions.splice(i, 1); });
    expect(makeSessionStore(TEST_DIR).conversationStartSeq(OWNER)).toBe(start);
  });

  it("is never written without /new marking it: a Claude-only registry gains no field", () => {
    const store = ownerOnClaude();
    say(store, "one");
    store.clearSdkSessionId(OWNER);
    store.setSdkSessionId(OWNER, "sdk-b");
    store.retireSdkSessionId(OWNER);
    store.ensureEntry("dm:other");
    expect(entriesOn(REGISTRY).some((e) => "startSeq" in e)).toBe(false);
    expect(store.conversationStartSeq(OWNER)).toBeUndefined();
  });
});

describe("session store: the transcript range a hand-off reads", () => {
  const say = (store: SessionStore, text: string, extra: Record<string, unknown> = {}): number => {
    const record = { role: "user" as const, content: text, channel: "telegram", timestamp: Date.now(), ...extra };
    store.append(OWNER, record);
    return (record as { seq?: number }).seq!;
  };
  const activeFile = (): string => join(TEST_DIR, readdirSync(TEST_DIR).find((n) => n.endsWith(".jsonl") && !n.startsWith("_") && n.includes("alex"))!);

  it.skipIf(process.getuid?.() === 0)("tells an unreadable transcript from an empty one", () => {
    const store = ownerOnClaude();
    const one = say(store, "one");
    const two = say(store, "two");
    expect(store.readTranscriptRange(OWNER, one, two, 500)).toMatchObject({ complete: true, records: [{ content: "one" }, { content: "two" }] });
    const file = activeFile();
    chmodSync(file, 0o000);
    try {
      // The search answers "nothing there"; the range read says it could not read it.
      expect(store.searchTranscript(OWNER, { fromSeq: one, toSeq: two, limit: 500 })).toEqual([]);
      expect(store.readTranscriptRange(OWNER, one, two, 500)).toEqual({ records: [], complete: false });
    } finally {
      chmodSync(file, 0o600);
    }
    // A key with no transcript at all has nothing to tell, and that is complete.
    expect(store.readTranscriptRange("dm:nobody", 1, 10, 500)).toEqual({ records: [], complete: true });
  });

  it.skipIf(process.getuid?.() === 0)("a directory that cannot be listed hides the archives: the read is incomplete, though the active file is read", () => {
    const store = ownerOnClaude();
    const one = say(store, "one");
    const two = say(store, "two");
    chmodSync(TEST_DIR, 0o300);
    try {
      expect(store.readTranscriptRange(OWNER, one, two, 500)).toMatchObject({ complete: false, records: [{ content: "one" }, { content: "two" }] });
    } finally {
      chmodSync(TEST_DIR, 0o700);
    }
    expect(store.readTranscriptRange(OWNER, one, two, 500).complete).toBe(true);
  });

  it("reads no legacy sidecar: its seqs are another run's, and its records do not crowd the range out", () => {
    const store = ownerOnClaude();
    const one = say(store, "one");
    const two = say(store, "two");
    const later = Date.now() + 60_000;
    const lines = Array.from({ length: 600 }, (_, i) => JSON.stringify({ seq: i + 1, role: "user", content: `legacy ${i}`, channel: "telegram", timestamp: later + i }));
    writeFileSync(activeFile().replace(/\.jsonl$/, ".legacy-20260301-120000.jsonl"), `${lines.join("\n")}\n`);
    // What the search does with it: the legacy records fill the limit.
    expect(store.searchTranscript(OWNER, { fromSeq: one, toSeq: two, limit: 500 }).some((m) => m.content === "one")).toBe(false);
    expect(store.readTranscriptRange(OWNER, one, two, 500)).toMatchObject({ complete: true, records: [{ content: "one" }, { content: "two" }] });
    expect(store.readTranscriptRange(OWNER, one, two, 500).records).toHaveLength(2);
  });
});
