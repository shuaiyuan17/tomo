import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { beforeAll, describe, expect, it, vi } from "vitest";
import type { SessionEntry } from "../src/sessions/types.js";
import type { CronJob } from "../src/cron/types.js";
import {
  backupBehind, checkCleanup, checkCron, checkReference, checkImport, checkRegistry, checkRekey, checkSeed, checkStemRecorded, checkTable, checkWholeFile, linkSignature, parseRegistry,
  type CleanupFacts, type CronFacts, type RegistryFacts, type RekeyFacts, type WholeFileFacts,
} from "./helpers/store-checker.js";
import { enumerate, KILL_BEFORE, type Scenario } from "./helpers/store-harness.js";

vi.mock("node:fs", async (importOriginal) => (await import("./helpers/rewrite-fs-seam.js")).seamFs(await importOriginal()));
vi.mock("../src/sleep.js", async (importOriginal) => (await import("./helpers/rewrite-fs-seam.js")).seamSleep(await importOriginal()));

beforeAll(() => { vi.useFakeTimers({ toFake: ["Date"] }); });

/**
 * Each code of the store checkers, both ways: the state that must raise it,
 * and the nearest state that must not (docs/store-invariants.md). The
 * checkers are pure; only `nondeterministic` comes from the harness itself.
 */

const NOW = Date.UTC(2030, 0, 1);

function entry(key: string, sid: string, opts: Partial<SessionEntry> = {}): SessionEntry {
  return { channelKey: key, sdkSessionId: sid, unlinkedAt: null, expiresAt: null, ...opts } as SessionEntry;
}
const reg = (...e: SessionEntry[]) => JSON.stringify({ sessions: e });

const A0 = entry("dm:alex", "s0", { unlinkedAt: 1 });
const A1 = entry("dm:alex", "s1");
const A2 = entry("dm:alex", "s2");
const G = entry("telegram:-100", "g1");
const OLD = reg(A1, G);
const NEW = reg({ ...A1, unlinkedAt: 2 }, A2, G);

function facts(after: string | null, over: Partial<RegistryFacts> = {}): RegistryFacts {
  const sig = (t: string) => linkSignature(parseRegistry(t) as SessionEntry[]);
  return {
    before: OLD, afterOp: after, after, bak: after,
    allowed: [sig(OLD), sig(NEW)], expected: sig(NEW),
    out: { ok: true, killed: false, threw: false },
    rewroteUnreadable: false,
    sdkBefore: ["s1", "s2", "g1"], sdkAfter: ["s1", "s2", "g1"],
    dirNames: ["_sessions.json"], now: NOW,
    ...over,
  };
}

describe("checkRegistry", () => {
  it("passes the operation run whole", () => {
    expect(checkRegistry(facts(NEW))).toEqual([]);
  });

  it.each<[string, RegistryFacts, RegistryFacts]>([
    ["rewrote-unreadable", facts(NEW, { rewroteUnreadable: true }), facts(NEW)],
    ["missing-registry", facts(null), facts(null, { before: null })],
    ["torn-registry", facts('{"sessions":[{"chan'), facts(NEW)],
    ["mixed", facts(reg({ ...A1, unlinkedAt: 2 }, G), { out: { ok: false, killed: true, threw: false } }), facts(OLD, { out: { ok: false, killed: true, threw: false } })],
    ["false-ok", facts(OLD), facts(OLD, { out: { ok: false, killed: false, threw: true } })],
    ["false-fail", facts(NEW, { out: { ok: false, killed: false, threw: true } }), facts(OLD, { out: { ok: false, killed: false, threw: true } })],
    ["two-active:dm:alex", facts(reg(A1, A2, G), { allowed: [linkSignature([A1, A2, G])], expected: linkSignature([A1, A2, G]) }), facts(NEW)],
    ["forgot:g1", facts(reg({ ...A1, unlinkedAt: 2 }, A2), { allowed: [linkSignature([{ ...A1, unlinkedAt: 2 }, A2])], expected: linkSignature([{ ...A1, unlinkedAt: 2 }, A2]) }),
      facts(reg({ ...A1, unlinkedAt: 2 }, A2), { allowed: [linkSignature([{ ...A1, unlinkedAt: 2 }, A2])], expected: linkSignature([{ ...A1, unlinkedAt: 2 }, A2]), sdkAfter: ["s1", "s2"] })],
    ["deleted-live:s2", facts(NEW, { sdkAfter: ["s1", "g1"] }), facts(reg({ ...A1, unlinkedAt: 2 }, { ...A2, expiresAt: NOW - 1 }, G), { sdkAfter: ["s1", "g1"], allowed: [linkSignature([{ ...A1, unlinkedAt: 2 }, A2, G])] })],
    ["memory-ahead", facts(OLD, { out: { ok: false, killed: false, threw: true }, memory: { key: "dm:alex", answered: "s2", onDisk: "s1" } }),
      facts(OLD, { out: { ok: false, killed: false, threw: true }, memory: { key: "dm:alex", answered: "s1", onDisk: "s1" } })],
    ["bak-torn", facts(NEW, { bak: "{" }), facts(NEW, { bak: null })],
    ["bak-stale", facts(NEW, { bak: OLD }), facts(NEW, { bak: reg({ ...A1, unlinkedAt: 2 }, A2, G, entry("telegram:-500", "x1", { unlinkedAt: 1 })) })],
    ["lock-left", facts(NEW, { dirNames: ["_sessions.json", "_sessions.json.lock"] }), facts(NEW, { dirNames: ["_sessions.json", "_sessions.json.lock-other"] })],
    ["orphan-tmp", facts(NEW, { dirNames: ["_sessions.json.bak.123.0e7d1c1a-1111-4222-8333-944455556666.tmp"] }), facts(NEW, { dirNames: ["_sessions.json.bak"] })],
    ["corrupt-pileup", facts(NEW, { dirNames: ["_sessions.json.corrupt-1", "_sessions.json.corrupt-2"] }), facts(NEW, { dirNames: ["_sessions.json.corrupt-1"] })],
    ["lost-update:cli", facts(NEW, { mustHold: [{ what: "cli", holds: (e) => e.every((x) => x.channelKey !== "telegram:-100") }] }),
      facts(NEW, { mustHold: [{ what: "cli", holds: (e) => e.some((x) => x.channelKey === "telegram:-100") }] })],
  ])("%s, and the nearest state without it", (code, bad, good) => {
    expect(checkRegistry(bad)).toContain(code);
    expect(checkRegistry(good)).not.toContain(code);
  });

  it("an extra retired entry in .bak restores harmlessly; a missing or extra active one does not", () => {
    const now = parseRegistry(NEW) as SessionEntry[];
    expect(backupBehind(now, [...now, entry("telegram:-500", "x1", { unlinkedAt: 1 })])).toBe(false);
    expect(backupBehind(now, [...now, entry("telegram:-500", "x1")])).toBe(true);
    expect(backupBehind(now, now.slice(1))).toBe(true);
  });

  it("the signature ignores stats and titles but not a link's runtime or parked sessions", () => {
    expect(linkSignature([A0, { ...A1, title: "x" } as SessionEntry])).toBe(linkSignature([A0, A1]));
    expect(linkSignature([{ ...A1, runtime: "opencode" } as SessionEntry])).not.toBe(linkSignature([A1]));
    expect(linkSignature([{ ...A1, parked: { opencode: { id: "p" } } } as unknown as SessionEntry])).not.toBe(linkSignature([A1]));
  });
});

const rowsOf = (t: string) => JSON.stringify(Object.entries(JSON.parse(t) as Record<string, unknown>).sort());
const FILE_OLD = JSON.stringify({ a: 1, bad: "not a row" });
const FILE_NEW = JSON.stringify({ a: 1, b: 2, bad: "not a row" });

function file(after: string | null, over: Partial<WholeFileFacts> = {}): WholeFileFacts {
  return {
    before: FILE_OLD, afterOp: after, after,
    allowed: [rowsOf(FILE_OLD), rowsOf(FILE_NEW)], expected: rowsOf(FILE_NEW),
    out: { ok: true, killed: false }, unreadable: false,
    keep: [JSON.stringify(["bad", "not a row"])],
    dirNames: ["pauses.json"], tmpPattern: /^pauses\.json\..*\.tmp$/,
    ...over,
  };
}

describe("checkWholeFile", () => {
  it("passes the change written whole", () => {
    expect(checkWholeFile(file(FILE_NEW), rowsOf)).toEqual([]);
  });

  it.each<[string, WholeFileFacts, WholeFileFacts]>([
    ["rewrote-unreadable", file(FILE_NEW, { unreadable: true }), file(FILE_NEW)],
    ["missing-file", file(null), file(null, { before: null, allowed: ["absent"] })],
    ["mixed", file(JSON.stringify({ b: 2, bad: "not a row" })), file(FILE_OLD, { out: { ok: false, killed: true } })],
    ["torn-file", file('{"a":'), file(FILE_NEW)],
    ["false-ok", file(FILE_OLD), file(FILE_OLD, { refused: true })],
    ['dropped-row:["bad","not a row"]', file(JSON.stringify({ a: 1, b: 2 }), { allowed: [rowsOf(JSON.stringify({ a: 1, b: 2 }))] }), file(FILE_NEW)],
    ["orphan-tmp", file(FILE_NEW, { dirNames: ["pauses.json.123.tmp"] }), file(FILE_NEW, { dirNames: ["pauses.json"] })],
  ])("%s, and the nearest state without it", (code, bad, good) => {
    expect(checkWholeFile(bad, rowsOf)).toContain(code);
    expect(checkWholeFile(good, rowsOf)).not.toContain(code);
  });
});

describe("checkTable", () => {
  const out = (ok: boolean, threw = !ok) => ({ ok, killed: false, threw });
  it.each([
    ["mixed", { before: "A", expected: "B", after: "C", out: out(false) }, { before: "A", expected: "B", after: "A", out: out(false) }],
    ["false-ok", { before: "A", expected: "B", after: "A", out: out(true) }, { before: "A", expected: "B", after: "B", out: out(true) }],
    ["false-fail", { before: "A", expected: "B", after: "B", out: out(false) }, { before: "A", expected: "A", after: "A", out: out(false) }],
  ])("%s, and the nearest state without it", (code, bad, good) => {
    expect(checkTable(bad)).toContain(code);
    expect(checkTable(good)).not.toContain(code);
  });
});

function job(id: string, over: Partial<CronJob> = {}): CronJob {
  return { id, name: id, enabled: true, nextRunAt: NOW + 60_000, lastStatus: null, ...over } as CronJob;
}

function cron(over: Partial<CronFacts> = {}): CronFacts {
  return {
    dueAtStart: ["h"], runs: [{ jobId: "h", slot: NOW - 1000, completed: true, seq: 5 }],
    after: [job("h", { lastStatus: "ok" })],
    removed: new Map(), disabled: new Map(), names: new Map([["h", "hourly"]]), told: new Set(), now: NOW,
    ...over,
  };
}

describe("checkCron", () => {
  it("passes a due job run once and rescheduled", () => {
    expect(checkCron(cron())).toEqual([]);
  });

  it.each<[string, CronFacts, CronFacts]>([
    ["ran-after-remove:hourly", cron({ removed: new Map([["h", 3]]), after: [] }), cron({ removed: new Map([["h", 7]]), after: [] })],
    ["ran-disabled:hourly", cron({ disabled: new Map([["h", 3]]) }), cron({ disabled: new Map([["h", 7]]) })],
    ["ran-twice:hourly", cron({ runs: [{ jobId: "h", slot: 1, completed: true, seq: 1 }, { jobId: "h", slot: 1, completed: true, seq: 2 }] }),
      cron({ runs: [{ jobId: "h", slot: 1, completed: true, seq: 1 }, { jobId: "h", slot: 2, completed: true, seq: 2 }] })],
    ["resurrected:hourly", cron({ removed: new Map([["h", 9]]) }), cron({ removed: new Map([["h", 9]]), after: [] })],
    ["lost-run:hourly", cron({ runs: [], after: [job("h", { enabled: false, nextRunAt: null })] }),
      cron({ runs: [], after: [job("h", { enabled: false, nextRunAt: null })], told: new Set(["h"]) })],
    ["false-ok:hourly", cron({ runs: [{ jobId: "h", slot: 1, completed: false, seq: 1 }] }), cron({ runs: [{ jobId: "h", slot: 1, completed: false, seq: 1 }], after: [job("h", { lastStatus: "interrupted", interruptNotifiedAt: NOW } as Partial<CronJob>)] })],
    ["dead-shape:hourly", cron({ after: [job("h", { lastStatus: "ok", nextRunAt: null })] }), cron({ after: [job("h", { lastStatus: "ok", enabled: false, nextRunAt: null })] })],
    ["ghost-next:hourly", cron({ after: [job("h", { lastStatus: "ok", enabled: false })] }), cron({ after: [job("h", { lastStatus: "ok", enabled: false, nextRunAt: null })] })],
    ["untold:hourly", cron({ after: [job("h", { lastStatus: "ok", skipNotice: { at: NOW } } as unknown as Partial<CronJob>)] }), cron()],
  ])("%s, and the nearest state without it", (code, bad, good) => {
    expect(checkCron(bad)).toContain(code);
    expect(checkCron(good)).not.toContain(code);
  });

  it("a one-shot run twice is a duplicate whatever slot each turn read; a recurring job's two slots are not", () => {
    const twice = [{ jobId: "h", slot: 1, completed: true, seq: 1 }, { jobId: "h", slot: 2, completed: true, seq: 2 }];
    expect(checkCron(cron({ runs: twice, oneShots: new Set(["h"]) }))).toContain("ran-twice:hourly");
    expect(checkCron(cron({ runs: twice }))).not.toContain("ran-twice:hourly");
  });

  it("false-interrupted:hourly only when no process died", () => {
    const interrupted = cron({ after: [job("h", { lastStatus: "interrupted", lastInterruptedAt: NOW } as Partial<CronJob>)] });
    expect(checkCron({ ...interrupted, killed: false })).toContain("false-interrupted:hourly");
    expect(checkCron({ ...interrupted, killed: true })).not.toContain("false-interrupted:hourly");
  });

  it("reran-interrupted:hourly, and the nearest state without it", () => {
    const at = (slot: number) => cron({ dueAtStart: [], runs: [{ jobId: "h", slot, completed: true, seq: 1 }], interrupted: new Map([["h", 1]]) });
    expect(checkCron(at(1))).toContain("reran-interrupted:hourly");
    expect(checkCron(at(2))).not.toContain("reran-interrupted:hourly");
  });

  it("told-twice:hourly, and the nearest state without it", () => {
    expect(checkCron(cron({ toldCount: new Map([["h", 2]]) }))).toContain("told-twice:hourly");
    expect(checkCron(cron({ toldCount: new Map([["h", 1]]) }))).not.toContain("told-twice:hourly");
  });

  it("a due run the owner's own change replaced is not lost", () => {
    const gone = cron({ runs: [], after: [job("h", { nextRunAt: NOW + 3_600_000 })] });
    expect(checkCron(gone)).toContain("lost-run:hourly");
    expect(checkCron({ ...gone, rescheduled: new Map([["h", 1]]) })).not.toContain("lost-run:hourly");
  });
});

describe("the checks beside the registry", () => {
  it.each([
    ["unrecorded-stem:telegram:-300", { key: "telegram:-300", gone: true, ledger: '{"stems":{}}' }, { key: "telegram:-300", gone: true, ledger: '{"stems":{"telegram:-300":"x"}}' }],
    ["unrecorded-stem:telegram:-300", { key: "telegram:-300", gone: true, ledger: null }, { key: "telegram:-300", gone: false, ledger: null }],
  ])("%s, and the nearest state without it", (code, bad, good) => {
    expect(checkStemRecorded(bad)).toContain(code);
    expect(checkStemRecorded(good)).not.toContain(code);
  });

  it("bak-missing, and the nearest state without it", () => {
    expect(checkSeed({ holdsLinks: true, bak: null })).toEqual(["bak-missing"]);
    expect(checkSeed({ holdsLinks: true, bak: "{}" })).toEqual([]);
    expect(checkSeed({ holdsLinks: false, bak: null })).toEqual([]);
  });

  const rekey = (over: Partial<RekeyFacts> = {}): RekeyFacts => ({
    notes: ["a", "b"], expectedNotes: ["a", "b"], oldNotes: [],
    seqCounts: new Map([[1, 1], [2, 1]]), expectedSeqs: [1, 2], readable: 2, ...over,
  });

  it("passes a re-key done whole", () => {
    expect(checkRekey(rekey())).toEqual([]);
  });

  it.each<[string, Partial<RekeyFacts>, Partial<RekeyFacts>]>([
    ["lost-note", { notes: ["a"] }, { notes: ["a", "b"] }],
    ["dup-note", { notes: ["a", "b", "a"] }, { notes: ["a", "b"] }],
    ["stranded-note", { oldNotes: ["b"] }, { oldNotes: [] }],
    ["lost-transcript:2", { seqCounts: new Map([[1, 1]]), readable: 1 }, { seqCounts: new Map([[1, 1], [2, 1]]) }],
    ["dup-transcript:2", { seqCounts: new Map([[1, 1], [2, 2]]) }, { seqCounts: new Map([[1, 1], [2, 1]]) }],
    ["unreadable-transcript", { readable: 0 }, { readable: 2 }],
  ])("%s, and the nearest state without it", (code, bad, good) => {
    expect(checkRekey(rekey(bad))).toContain(code);
    expect(checkRekey(rekey(good))).not.toContain(code);
  });

  const cleanup = (over: Partial<CleanupFacts> = {}): CleanupFacts => ({
    registryUnreadable: false, sdkBefore: ["s1", "x1"], sdkAfter: ["s1"], expiredId: "x1", expiredNamed: false, ...over,
  });

  it.each<[string, Partial<CleanupFacts>, Partial<CleanupFacts>]>([
    ["cleaned-unreadable", { registryUnreadable: true, sdkAfter: [] }, { registryUnreadable: true, sdkAfter: ["s1", "x1"] }],
    ["expired-kept:x1", { sdkAfter: ["s1", "x1"] }, { sdkAfter: ["s1"] }],
    ["expired-kept:x1", { expiredNamed: true }, { expiredNamed: false }],
  ])("%s, and the nearest state without it", (code, bad, good) => {
    expect(checkCleanup(cleanup(bad))).toContain(code);
    expect(checkCleanup(cleanup(good))).not.toContain(code);
  });
});

describe("checkReference", () => {
  it("wrong-result, and the nearest states without it", () => {
    expect(checkReference({ undisturbed: true, landed: false })).toEqual(["wrong-result"]);
    expect(checkReference({ undisturbed: true, landed: true })).toEqual([]);
    expect(checkReference({ undisturbed: false, landed: false })).toEqual([]);
    expect(checkReference({ undisturbed: true, landed: null })).toEqual([]);
  });
});

describe("checkImport", () => {
  it.each([
    ["refused-after-import", { listed: "refused" as const, expectedIds: ["a"], undigested: false }, { listed: ["a"], expectedIds: ["a"], undigested: false }],
    ["lost-job:b", { listed: ["a"], expectedIds: ["a", "b"], undigested: false }, { listed: ["a", "b"], expectedIds: ["a", "b"], undigested: false }],
    ["undigested-import", { listed: ["a"], expectedIds: ["a"], undigested: true }, { listed: ["a"], expectedIds: ["a"], undigested: false }],
  ])("%s, and the nearest state without it", (code, bad, good) => {
    expect(checkImport(bad)).toContain(code);
    expect(checkImport(good)).not.toContain(code);
  });
});

describe("nondeterministic", () => {
  /** Writes `pauses.json` then `summons.json` on its first run, the other way round after. */
  function scenario(flips: boolean): Scenario<{ dir: string }> {
    let runs = 0;
    return {
      name: flips ? "flips" : "steady",
      setup: (w) => ({ dir: w.dataDir }),
      op: (c) => {
        const order = flips && runs++ > 0 ? ["summons.json", "pauses.json"] : ["pauses.json", "summons.json"];
        for (const name of order) writeFileSync(join(c.dir, name), "{}");
      },
      recover: () => {},
      check: () => [],
    };
  }

  it("is raised when a run reaches another point than its dry run did there, and not when it reaches the same", async () => {
    expect([...(await enumerate(scenario(true), KILL_BEFORE)).tally.keys()]).toContain("nondeterministic:0");
    expect([...(await enumerate(scenario(false), KILL_BEFORE)).tally.keys()]).toEqual(["none"]);
  });
});
