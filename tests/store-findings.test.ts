import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { beforeAll, describe, expect, it, vi } from "vitest";

vi.mock("node:fs", async (importOriginal) => (await import("./helpers/rewrite-fs-seam.js")).seamFs(await importOriginal()));
vi.mock("../src/sleep.js", async (importOriginal) => (await import("./helpers/rewrite-fs-seam.js")).seamSleep(await importOriginal()));
vi.mock("../src/db/sqlite.js", async (importOriginal) => (await import("./helpers/store-db-seam.js")).seamSqlite(await importOriginal()));

import { CronScheduler } from "../src/cron/scheduler.js";
import { CronStore } from "../src/cron/store.js";
import type { Agent } from "../src/agent.js";
import { SessionStore } from "../src/sessions/store.js";
import { transcriptFileStem } from "../src/sessions/transcript-names.js";
import { fsSeam } from "./helpers/rewrite-fs-seam.js";
import { advance, bury, makeStoreWorld, pinnedStore, runScenario } from "./helpers/store-harness.js";
import {
  activeId, BOB, entries, N1, N2, newStore, OLD_DM, OWNER, REGISTRY_SCENARIOS, registryFixture, registryPath, S1, sdkIds, STUB, X1,
} from "./helpers/store-registry.js";
import { cronFixture, jobsByName } from "./helpers/store-cron.js";
import { KEYED_SCENARIOS, pausedAfterRestart } from "./helpers/store-keyed.js";
import { PauseStore } from "../src/sessions/pause-store.js";
import { SummonStore } from "../src/sessions/summon-store.js";
import { FileLockTimeoutError } from "../src/file-lock.js";
import { holdFileLockAsLiveOwner } from "./helpers/lock-fixtures.js";

/**
 * One run per finding of docs/store-invariants.md, with what the stores hold
 * afterwards (`pinnedStore("…")`), and the invariants a slice of the harness
 * cannot show on its own. When a fix makes a pinned assertion fail, update
 * the doc and flip the pin.
 */

vi.setConfig({ testTimeout: 30_000 });
beforeAll(() => { vi.useFakeTimers({ toFake: ["Date"] }); });

const seam = fsSeam();
const S = REGISTRY_SCENARIOS;

/** Index of the n-th point (from 0) with this label in a run's points. */
function nth(points: { label: string; index: number }[], label: string, n = 0): number {
  const hit = points.filter((p) => p.label === label)[n];
  if (!hit) throw new Error(`no point ${label} #${n}`);
  return hit.index;
}

describe("R1 (fixed): a link over a linked session is one save", () => {
  it("a kill before or after any write point leaves the old link or the new one, never neither", async () => {
    const dry = await runScenario(S.LINK_NEW);
    expect(dry.points.filter((p) => p.label === "rename:registry")).toHaveLength(1);
    for (const p of dry.points.filter((q) => q.write)) {
      for (const when of ["before", "after"] as const) {
        const res = await runScenario(S.LINK_NEW, { plan: { kind: "kill", actor: "daemon", index: p.index, when } });
        expect(res.violations, `${when} ${p.label} #${p.index}`).toEqual([]);
        expect([S1, N1], `${when} ${p.label} #${p.index}`).toContain(activeId(entries(res.world), OWNER));
      }
    }
  });

  it("a failed save throws and changes nothing; the caller's retry after the next turn links it (the daemon lives)", async () => {
    const dry = await runScenario(S.LINK_NEW);
    const res = await runScenario(S.LINK_NEW, { plan: { kind: "fault", actor: "daemon", index: nth(dry.points, "open-w:registry.tmp"), code: "ENOSPC" } });
    expect(res.out.error).toBeDefined();
    const w = res.world;
    expect(activeId(entries(w), OWNER)).toBe(S1);
    // What SessionLinkStore does with a refused write: retried at the next turn's completion.
    const store = newStore(w);
    store.setSdkSessionId(OWNER, N1);
    expect(activeId(entries(w), OWNER)).toBe(N1);
    expect(entries(w).some((e) => e.channelKey === OWNER && e.sdkSessionId === S1 && e.unlinkedAt !== null)).toBe(true);
  });
});

describe("R2 (fixed): an expired SDK file the cleanup could not delete keeps its entry", () => {
  it("unlink fails: the entry and the file stay, and the next start deletes the file and forgets the entry", async () => {
    const dry = await runScenario(S.CLEANUP);
    const unlink = nth(dry.points, "unlink:session");
    let afterFault: { files: string[]; named: boolean } | undefined;
    const res = await runScenario(S.CLEANUP, {
      plan: { kind: "fault", actor: "daemon", index: unlink, code: "EACCES" },
      afterOp: (w) => { afterFault = { files: sdkIds(w), named: entries(w).some((e) => e.sdkSessionId === X1) }; },
    });
    expect(afterFault).toEqual({ files: expect.arrayContaining([X1]), named: true });
    expect(res.violations).toEqual([]);
    expect(sdkIds(res.world)).not.toContain(X1);
    expect(entries(res.world).some((e) => e.sdkSessionId === X1)).toBe(false);
  });
});

describe("R3 (fixed): a re-key that cannot tell whether a transcript is there refuses, and its retry moves the history", () => {
  it("an I/O error on any look at a transcript leaves no violation; the history reaches the new key", async () => {
    const dry = await runScenario(S.REKEY);
    const looks = dry.points.filter((q) => q.label === "exists:transcript" || q.label === "stat:transcript");
    expect(looks.some((q) => q.label === "stat:transcript")).toBe(true);
    for (const p of looks) {
      const r = await runScenario(S.REKEY, { plan: { kind: "fault", actor: "daemon", index: p.index, code: "EIO" } });
      expect(r.violations, `${p.label} #${p.index}`).toEqual([]);
    }
    // The re-key's own family listing (the last stat; the one before is the legacy migration's, which defers on a throw): the
    // re-key throws before it changes anything, and the retry (the scenario's recovery) completes it.
    const family = looks.filter((q) => q.label === "stat:transcript").at(-1)!;
    const res = await runScenario(S.REKEY, { plan: { kind: "fault", actor: "daemon", index: family.index, code: "EIO" } });
    expect(res.out.error).toBeDefined();
    const w = res.world;
    expect(activeId(entries(w), BOB)).toBeDefined();
    expect(existsSync(join(w.sessionsDir, `${transcriptFileStem(OLD_DM)}.jsonl`))).toBe(false);
    expect(newStore(w, { cleanup: false }).get(BOB).messages).not.toEqual([]);
  });

  it("the family is listed before anything changes: no ledger or registry write comes before its last look", async () => {
    const dry = await runScenario(S.REKEY);
    const lastLook = dry.points.filter((q) => q.label === "stat:transcript").at(-1)!.index;
    const firstChange = dry.points.find((q) => q.write && (q.label.endsWith(":ledger") || q.label.endsWith(":ledger.tmp") || q.label.endsWith(":registry") || q.label.endsWith(":registry.tmp")) && q.index > nth(dry.points, "readFile:registry"))!.index;
    expect(lastLook).toBeLessThan(firstChange);
  });
});

describe("R4: a link change that failed stays in memory while a bookkeeping change is unsaved", () => {
  it("the same process answers the link the caller was told failed, and the next bookkeeping save publishes it", () => {
    const w = makeStoreWorld();
    registryFixture(w);
    const daemon = newStore(w);
    seam.reset();
    seam.sleepHook = (ms) => advance(ms);
    seam.failing = { actor: "daemon", role: "registry.tmp", code: "ENOSPC" };
    seam.as("daemon", () => {
      daemon.touchSession(OWNER);
      expect(() => daemon.setSdkSessionId(STUB, N2)).toThrow(/ENOSPC/);
    });
    seam.failing = null;
    expect(activeId(entries(w), STUB)).toBe("");
    expect(daemon.getSessionLink(STUB)?.id, pinnedStore("R4")).toBe(N2);
    seam.as("daemon", () => daemon.touchSession(OWNER));
    expect(activeId(entries(w), STUB), pinnedStore("R4")).toBe(N2);
    seam.reset();
  });

  it("a relink over a linked session is not affected: with bookkeeping unsaved, its failed save is restored away", () => {
    const w = makeStoreWorld();
    registryFixture(w);
    const daemon = newStore(w);
    seam.reset();
    seam.sleepHook = (ms) => advance(ms);
    seam.failing = { actor: "daemon", role: "registry.tmp", code: "ENOSPC" };
    seam.as("daemon", () => {
      daemon.touchSession(STUB);
      expect(() => daemon.setSdkSessionId(OWNER, N2)).toThrow(/ENOSPC/);
    });
    seam.failing = null;
    expect(daemon.getSessionLink(OWNER)?.id).toBe(S1);
    seam.as("daemon", () => daemon.touchSession(STUB));
    expect(activeId(entries(w), OWNER)).toBe(S1);
    expect(entries(w).some((e) => e.sdkSessionId === N2)).toBe(false);
    seam.reset();
  });

  it("with nothing unsaved, a failed link change is re-read away (the documented case)", () => {
    const w = makeStoreWorld();
    registryFixture(w);
    const daemon = newStore(w);
    seam.reset();
    seam.failing = { actor: "daemon", role: "registry.tmp", code: "ENOSPC" };
    seam.as("daemon", () => { expect(() => daemon.setSdkSessionId(STUB, N2)).toThrow(/ENOSPC/); });
    seam.failing = null;
    expect(daemon.getSessionLink(STUB)).toBeUndefined();
    seam.reset();
  });
});

describe("Q1 (fixed): a registry lock that cannot be created refuses, as a held one does", () => {
  it("the link change throws before it reads or writes anything, so no other process's change can be lost; the retry links it", async () => {
    await runScenario(S.LINK_STUB);
    const plan = { kind: "fault" as const, actor: "daemon", index: 1, code: "EACCES" as const };
    const probe = await runScenario(S.LINK_STUB, { plan });
    expect(probe.fired?.point.label).toBe("mkdir:registry.lock");
    expect(String(probe.out.error)).toMatch(/EACCES/);
    expect(probe.points.some((p) => p.label === "readFile:registry" && p.index > 1)).toBe(false);
    expect(probe.violations).toEqual([]);
    expect(activeId(entries(probe.world), STUB)).not.toBe(N1);
    const store = newStore(probe.world, { cleanup: false });
    store.setSdkSessionId(STUB, N1);
    expect(activeId(entries(probe.world), STUB)).toBe(N1);
  });

  it("a save outside a mutator refuses too: the old-format migration on a read writes nothing and keeps the old file for the next load", () => {
    const w = makeStoreWorld();
    const oldFile = join(w.sessionsDir, "_sdk_sessions.json");
    writeFileSync(oldFile, JSON.stringify({ [OWNER]: S1 }));
    seam.reset();
    seam.failing = { actor: "daemon", role: "registry.lock", code: "EACCES" };
    try {
      seam.as("daemon", () => { newStore(w, { cleanup: false }).getSessionLink(OWNER); });
    } finally { seam.failing = null; }
    expect(existsSync(registryPath(w))).toBe(false);
    expect(existsSync(oldFile)).toBe(true);
    seam.as("daemon", () => { expect(newStore(w, { cleanup: false }).getSessionLink(OWNER)?.id).toBe(S1); });
    expect(activeId(entries(w), OWNER)).toBe(S1);
    expect(existsSync(oldFile)).toBe(false);
    seam.reset();
  });

  it("bookkeeping skips: the file is left as it was", () => {
    const w = makeStoreWorld();
    registryFixture(w);
    const store = newStore(w, { cleanup: false });
    const before = readFileSync(registryPath(w), "utf-8");
    seam.reset();
    seam.failing = { actor: "daemon", role: "registry.lock", code: "EACCES" };
    try {
      seam.as("daemon", () => {
        expect(() => store.setChatTitle(STUB, "Renamed")).not.toThrow();
        expect(() => store.setSdkSessionId(STUB, N1)).toThrow(/EACCES/);
      });
    } finally { seam.failing = null; }
    expect(readFileSync(registryPath(w), "utf-8")).toBe(before);
    seam.reset();
  });
});

describe("a registry lock held by a live process past the timeout", () => {
  it("a link change refuses and leaves the file as it was; bookkeeping skips", () => {
    const w = makeStoreWorld();
    registryFixture(w);
    const store = newStore(w, { cleanup: false });
    const before = readFileSync(registryPath(w), "utf-8");
    const seam = fsSeam();
    seam.reset();
    seam.sleepHook = (ms) => advance(ms);
    holdFileLockAsLiveOwner(`${registryPath(w)}.lock`);
    expect(() => store.setSdkSessionId(STUB, N1)).toThrow(FileLockTimeoutError);
    expect(store.getSdkSessionId(STUB)).toBeUndefined();
    expect(() => store.setChatTitle(STUB, "Renamed")).not.toThrow();
    expect(readFileSync(registryPath(w), "utf-8")).toBe(before);
    seam.reset();
  });
});

/** A `SummonStore` whose every rewrite fails while `fn` runs. */
function withFailingKeyedWrites<T>(fn: () => T): T {
  seam.reset();
  seam.failing = { actor: "daemon", role: "keyed.tmp", code: "ENOSPC" };
  try { return seam.as("daemon", fn); } finally { seam.failing = null; }
}

const MIN = 60_000;
const GROUP_A = "telegram:-100";
const GROUP_B = "telegram:-200";
const summonedAfterRestart = (path: string, key: string, now: number) => new SummonStore(path).get(key, now).entry !== undefined;

describe("K1d (fixed): a /dismiss whose write failed is carried to disk by the group's own messages", () => {
  it("held unsaved, it is said to hold only until a restart; the group's next message a minute on writes it, and a restart keeps it dismissed", () => {
    const w = makeStoreWorld();
    const path = join(w.dataDir, "summons.json");
    const t0 = Date.now();
    const store = new SummonStore(path);
    store.set(GROUP_A, "alex", t0);
    withFailingKeyedWrites(() => store.delete(GROUP_A, t0));
    expect(store.hasUnsaved()).toBe(true);
    // Within the retry interval the group's message does not write again.
    expect(store.get(GROUP_A, t0 + 30_000).entry).toBeUndefined();
    expect(summonedAfterRestart(path, GROUP_A, t0 + 59 * MIN)).toBe(true);
    // The group writes on: its message's routing read carries the dismissal to disk.
    store.touch(GROUP_A, t0 + 5 * MIN);
    expect(store.get(GROUP_A, t0 + 5 * MIN).entry).toBeUndefined();
    expect(store.hasUnsaved()).toBe(false);
    expect(summonedAfterRestart(path, GROUP_A, t0 + 59 * MIN)).toBe(false);
    seam.reset();
  });

  it("while the disk still refuses, each retry is one write a minute at most, never a loop", () => {
    const w = makeStoreWorld();
    const path = join(w.dataDir, "summons.json");
    const t0 = Date.now();
    const store = new SummonStore(path);
    store.set(GROUP_A, "alex", t0);
    const [perWrite, failed] = withFailingKeyedWrites(() => {
      store.delete(GROUP_A, t0);
      const one = seam.failed;
      for (let s = 1; s <= 150; s++) store.get(GROUP_A, t0 + s * 1000);
      return [one, seam.failed];
    });
    // The dismissal's own write, then one retry at +60 s and one at +120 s.
    expect(perWrite).toBeGreaterThan(0);
    expect(failed).toBe(3 * perWrite);
    expect(store.hasUnsaved()).toBe(true);
    seam.reset();
  });

  it("another summoned group's traffic rewrites the whole map, and the dismissal lands", () => {
    const w = makeStoreWorld();
    const path = join(w.dataDir, "summons.json");
    const t0 = Date.now();
    const store = new SummonStore(path);
    store.set(GROUP_A, "alex", t0);
    store.set(GROUP_B, "alex", t0);
    withFailingKeyedWrites(() => store.delete(GROUP_A));
    store.touch(GROUP_B, t0 + MIN);
    expect(summonedAfterRestart(path, GROUP_A, t0 + 2 * MIN)).toBe(false);
    expect(summonedAfterRestart(path, GROUP_B, t0 + 2 * MIN)).toBe(true);
  });
});

describe("K1s: a failed /summon is retried by the group's next message", () => {
  it("the first touch of a new summon rewrites the file", () => {
    const w = makeStoreWorld();
    const path = join(w.dataDir, "summons.json");
    const t0 = Date.now();
    const store = new SummonStore(path);
    withFailingKeyedWrites(() => store.set(GROUP_A, "alex", t0));
    expect(summonedAfterRestart(path, GROUP_A, t0 + MIN)).toBe(false);
    store.touch(GROUP_A, t0 + 10_000);
    expect(summonedAfterRestart(path, GROUP_A, t0 + MIN)).toBe(true);
  });

  it("later touches rewrite it at most once a minute", () => {
    const w = makeStoreWorld();
    const path = join(w.dataDir, "summons.json");
    const t0 = Date.now();
    const store = new SummonStore(path);
    store.set(GROUP_A, "alex", t0);
    store.touch(GROUP_A, t0 + 1000);
    const stored = () => (JSON.parse(readFileSync(path, "utf-8")) as { summons: Record<string, { lastActivityAt: number }> }).summons[GROUP_A]!.lastActivityAt;
    expect(stored()).toBe(t0 + 1000);
    store.touch(GROUP_A, t0 + 30_000);
    expect(stored()).toBe(t0 + 1000);
    store.touch(GROUP_A, t0 + 61_000);
    expect(stored()).toBe(t0 + 61_000);
  });
});

describe("K1p (fixed): a /pause or /resume whose write failed is carried to disk by the next group message", () => {
  it("/pause held unsaved is said to hold only until a restart; a group message a minute on writes it, and a restart keeps the pause", () => {
    const w = makeStoreWorld();
    const path = join(w.dataDir, "pauses.json");
    const t0 = Date.now();
    const store = withFailingKeyedWrites(() => {
      const s = new PauseStore(path);
      s.pause(GROUP_B, "Cy", t0);
      return s;
    });
    expect(store.isPaused(GROUP_B, t0)).toBe(true);
    expect(store.hasUnsaved()).toBe(true);
    expect(pausedAfterRestart(w, GROUP_B)).toBe(false);
    // Any group's message asks whether it is paused; a minute after the failure that writes the pause.
    expect(store.isPaused("telegram:-300", t0 + MIN)).toBe(false);
    expect(store.hasUnsaved()).toBe(false);
    expect(pausedAfterRestart(w, GROUP_B)).toBe(true);
    seam.reset();
  });

  it("/resume held unsaved is written the same way", () => {
    const w = makeStoreWorld();
    const path = join(w.dataDir, "pauses.json");
    const t0 = Date.now();
    const store = new PauseStore(path);
    store.pause(GROUP_B, "Cy", t0);
    withFailingKeyedWrites(() => store.resume(GROUP_B, t0));
    expect(store.hasUnsaved()).toBe(true);
    expect(pausedAfterRestart(w, GROUP_B)).toBe(true);
    store.isPaused(GROUP_B, t0 + MIN);
    expect(pausedAfterRestart(w, GROUP_B)).toBe(false);
  });
});

describe("P1 (fixed): an unreadable pauses.json pauses every group", () => {
  it.each([["0 bytes", ""], ["not JSON", "{\"version\":1,\"pauses\":{"]])("%s: every group is paused, no private chat is, and the file is kept", (_what, text) => {
    const w = makeStoreWorld();
    const path = join(w.dataDir, "pauses.json");
    writeFileSync(path, text);
    const store = new PauseStore(path);
    expect(store.isUnreadable()).toBe(true);
    expect(store.isPaused(GROUP_B)).toBe(true);
    expect(store.isPaused("imessage:iMessage;+;chat123456789")).toBe(true);
    expect(store.isPaused("telegram:12345")).toBe(false);
    expect(readFileSync(path, "utf-8")).toBe(text);
  });

  it("a /resume lifts it in that group only, in memory: it is said to hold only until a restart, and the file is kept", () => {
    const w = makeStoreWorld();
    const path = join(w.dataDir, "pauses.json");
    writeFileSync(path, "");
    const store = new PauseStore(path);
    expect(store.resume(GROUP_B)).toBe(true);
    expect(store.hasUnsaved()).toBe(true);
    expect(store.isPaused(GROUP_B)).toBe(false);
    expect(store.isPaused(GROUP_A)).toBe(true);
    expect(store.resume(GROUP_B)).toBe(false);
    store.pause(GROUP_B, "Cy");
    expect(store.isPaused(GROUP_B)).toBe(true);
    expect(readFileSync(path, "utf-8")).toBe("");
    expect(new PauseStore(path).isPaused(GROUP_B)).toBe(true);
  });

  it("an unreadable summons.json, by contrast, says so (the daemon treats the owner's session as mixed)", () => {
    const w = makeStoreWorld();
    const path = join(w.dataDir, "summons.json");
    writeFileSync(path, "");
    expect(new SummonStore(path).isUnreadable()).toBe(true);
  });
});

describe("C1 (fixed): a recurring job disabled while it runs", () => {
  it("is disabled after its outcome, with no next run until it is enabled again", () => {
    const w = makeStoreWorld();
    const store = cronFixture(w);
    const hourly = jobsByName(w).get("hourly")!;
    store.markStarted(hourly.id, Date.now());
    store.setEnabled(hourly.id, false);
    store.markRun(hourly.id, "ok");
    const after = jobsByName(w).get("hourly")!;
    expect(after.enabled).toBe(false);
    expect(after.lastStatus).toBe("ok");
    expect(after.nextRunAt).toBeNull();
    expect(store.getDueJobs().map((j) => j.name)).not.toContain("hourly");
    store.setEnabled(hourly.id, true);
    expect(jobsByName(w).get("hourly")!.nextRunAt).toBeGreaterThan(Date.now());
  });
});

describe("Q2: a job removed after its run was claimed", () => {
  it("runs that once and never again", async () => {
    const w = makeStoreWorld();
    const store = cronFixture(w);
    const reminder = jobsByName(w).get("reminder")!;
    const ran: string[] = [];
    const agent = {
      handleCronMessage: async (_m: string, _k: string, o: { jobId?: string }) => {
        if (o.jobId === reminder.id) store.remove(reminder.id);
        ran.push(o.jobId!);
        return true;
      },
      notifyOwner: async () => true,
    } as unknown as Agent;
    const tick = (s: CronScheduler) => (s as unknown as { tick(): Promise<void> }).tick();
    const s = new CronScheduler(agent, store);
    await tick(s);
    for (let i = 0; i < 10; i++) { advance(30_000); await tick(s); }
    expect(ran.filter((j) => j === reminder.id), pinnedStore("Q2")).toHaveLength(1);
    expect(store.get(reminder.id)).toBeUndefined();
  });
});

describe("notes", () => {
  it("N1: a start killed inside a recovery from .bak leaves one more name for the bad file", async () => {
    const dry = await runScenario(S.RECOVER_BAK);
    const res = await runScenario(S.RECOVER_BAK, { plan: { kind: "kill", actor: "daemon", index: nth(dry.points, "link:registry.corrupt"), when: "after" } });
    expect(res.violations, pinnedStore("N1")).toEqual(["corrupt-pileup"]);
    expect(readdirSync(res.world.sessionsDir).filter((n) => n.startsWith("_sessions.json.corrupt-"))).toHaveLength(2);
  });

  it("N2: a stub whose stem the ledger could not record is kept, and the clear returns", async () => {
    const dry = await runScenario(S.CLEAR_STUB);
    const res = await runScenario(S.CLEAR_STUB, { plan: { kind: "fault", actor: "daemon", index: nth(dry.points, "writeFile:ledger.tmp"), code: "ENOSPC" } });
    expect(res.out.ok).toBe(true);
    expect(res.violations, pinnedStore("N2")).toEqual(["false-ok"]);
    expect(entries(res.world).some((e) => e.channelKey === STUB && e.unlinkedAt === null)).toBe(true);
  });
});

describe("invariants a scenario does not show on its own", () => {
  it("a read-only reader (the web process) never recovers a 0-byte registry, nor writes anything", () => {
    const w = makeStoreWorld();
    registryFixture(w);
    writeFileSync(registryPath(w), "");
    seam.reset();
    seam.as("web", () => {
      expect(() => SessionStore.readSnapshot(w.sessionsDir, w.sdkDir)).toThrow(/could not be read/);
    });
    expect(seam.points.filter((p) => p.write)).toEqual([]);
    seam.reset();
  });

  it.each([
    ["not JSON", "{\"version\":1,\"pauses\":{\"telegram:-100\":"],
    ["no rows object", "{\"version\":1}"],
  ])("a whole-file store whose file is %s at start is never written over", (_what, text) => {
    const w = makeStoreWorld();
    const path = join(w.dataDir, "pauses.json");
    writeFileSync(path, text);
    const store = new PauseStore(path);
    store.pause("telegram:-200", "Cy");
    expect(store.isPaused("telegram:-200")).toBe(true);
    expect(readFileSync(path, "utf-8")).toBe(text);
  });

  it("an outcome write that keeps failing is retried once per tick, three times, then the job is parked; never run twice", async () => {
    const w = makeStoreWorld();
    const store = cronFixture(w);
    const reminder = jobsByName(w).get("reminder")!;
    // Only the reminder's outcome and the hourly job's claim write in these ticks, whatever the hour.
    store.setEnabled(jobsByName(w).get("daily")!.id, false);
    let runs = 0;
    const agent = {
      handleCronMessage: async (_m: string, _k: string, o: { jobId?: string }) => {
        if (o.jobId !== reminder.id) return true;
        runs++;
        // From the turn on, every write to a job row fails (a full disk for the table): the claim landed, the outcome cannot.
        seam.failing = { actor: "daemon", role: "cron_jobs", code: "SQLITE_FULL" };
        return true;
      },
      notifyOwner: async () => true,
    } as unknown as Agent;
    const s = new CronScheduler(agent, store);
    const tick = async () => { await (s as unknown as { tick(): Promise<void> }).tick(); for (let i = 0; i < 3; i++) await new Promise<void>((r) => setImmediate(r)); };
    seam.reset();
    seam.current = "daemon";
    await tick();
    const perTick: number[] = [seam.failed];
    for (let i = 0; i < 6; i++) {
      advance(30_000);
      const before = seam.failed;
      await tick();
      perTick.push(seam.failed - before);
    }
    seam.failing = null;
    advance(30_000);
    await tick();
    seam.current = null;
    expect(runs).toBe(1);
    // The reminder's outcome, and the hourly job's claim (refused: it stays due): one attempt each per tick, never a loop inside one.
    expect(Math.max(...perTick)).toBeLessThanOrEqual(2);
    expect(perTick.slice(1).every((n) => n > 0)).toBe(true);
    const after = new CronStore(w.dbPath).get(reminder.id)!;
    expect(after.enabled).toBe(false);
    expect(after.lastStatus).toBe("ok");
    seam.reset();
  });

  it("a kill between a run's claim and its turn reads as interrupted at the restart: told once, not re-run", async () => {
    const w = makeStoreWorld();
    const store = cronFixture(w);
    const reminder = jobsByName(w).get("reminder")!;
    const hourly = jobsByName(w).get("hourly")!;
    store.markStarted(reminder.id, Date.now());
    bury(w);
    advance(120_000);
    const told: string[] = [];
    const ran = new Map<string, number>();
    const agent = {
      handleCronMessage: async (_m: string, _k: string, o: { jobId?: string }) => { ran.set(o.jobId!, (ran.get(o.jobId!) ?? 0) + 1); return true; },
      notifyOwner: async (text: string) => { told.push(text); return true; },
    } as unknown as Agent;
    const s = new CronScheduler(agent, new CronStore(w.dbPath));
    const tick = async () => { await (s as unknown as { tick(): Promise<void> }).tick(); for (let i = 0; i < 3; i++) await new Promise<void>((r) => setImmediate(r)); };
    await tick();
    advance(11 * 60_000);
    await tick();
    expect(ran.get(reminder.id)).toBeUndefined();
    expect(ran.get(hourly.id)).toBe(1);
    expect(told.filter((t) => t.includes(reminder.id))).toHaveLength(1);
    const parked = new CronStore(w.dbPath).get(reminder.id)!;
    expect(parked.enabled).toBe(false);
    expect(parked.lastStatus).toBe("interrupted");
  });
});

describe("Q3 (fixed): pauses.json and summons.json are written durably", () => {
  it.each([["pauses", KEYED_SCENARIOS.PAUSE], ["summons", KEYED_SCENARIOS.DISMISS]] as const)("%s: the temp file is fsynced before the rename, and the directory after it", async (_file, scenario) => {
    const dry = await runScenario(scenario);
    const labels = dry.points.map((p) => p.label);
    const synced = labels.indexOf("fsync:keyed.tmp");
    const renamed = labels.findIndex((l) => l.startsWith("rename:"));
    expect(synced).toBeGreaterThanOrEqual(0);
    expect(synced).toBeLessThan(renamed);
    expect(labels.slice(renamed + 1)).toContain("fsync:other");
  });
});
