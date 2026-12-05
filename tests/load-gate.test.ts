import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LoadGate, overloadReason, parseDarwinSwap, parseLinuxSwap, type LoadReading } from "../src/agent/load-gate.js";
import { DEFAULT_LOAD_GATE } from "../src/config.js";
import { CronScheduler, LOAD_DEFER_MAX_MS, loadDeferrable } from "../src/cron/scheduler.js";
import { CronStore } from "../src/cron/store.js";
import type { Agent } from "../src/agent.js";
import { addAt, addEvery, editJobs, makeJobsDue, tick } from "./helpers/cron.js";
import { flush, spawnTask, subsessionHarness } from "./helpers/subsession-harness.js";

const cfg = DEFAULT_LOAD_GATE; // 4 per core, 1024 MB swap
const RAM = 16 * 1024;

describe("load gate: when the machine counts as overloaded", () => {
  it("at the per-core load threshold, and back only under 75% of it", () => {
    expect(overloadReason({ loadPerCore: 3.9 }, cfg, false, RAM)).toBeNull();
    expect(overloadReason({ loadPerCore: 4 }, cfg, false, RAM)).toMatch(/load 4\.0 per core/);
    // Hysteresis: 3.5 keeps it overloaded, 2.9 lets it go.
    expect(overloadReason({ loadPerCore: 3.5 }, cfg, true, RAM)).not.toBeNull();
    expect(overloadReason({ loadPerCore: 2.9 }, cfg, true, RAM)).toBeNull();
  });

  it("on low free swap only while a lot of swap is in use", () => {
    // 12/4: 13.4 GB of 14.3 GB used.
    expect(overloadReason({ loadPerCore: 1, swapUsedMb: 13_400, swapFreeMb: 900 }, cfg, false, RAM)).toMatch(/swap 13400 MB used, 900 MB free/);
    // macOS grows swap a file at a time: 1.2 GB used with 0.8 GB free is not pressure.
    expect(overloadReason({ loadPerCore: 1, swapUsedMb: 1_200, swapFreeMb: 800 }, cfg, false, RAM)).toBeNull();
    // Back only with 1.5x headroom.
    expect(overloadReason({ loadPerCore: 1, swapUsedMb: 6_000, swapFreeMb: 1_300 }, cfg, true, RAM)).not.toBeNull();
    expect(overloadReason({ loadPerCore: 1, swapUsedMb: 6_000, swapFreeMb: 1_600 }, cfg, true, RAM)).toBeNull();
    expect(overloadReason({ loadPerCore: 1, swapUsedMb: 13_400, swapFreeMb: 900 }, { ...cfg, minSwapFreeMb: 0 }, false, RAM)).toBeNull();
  });

  it("never while switched off, or with no config section at all", () => {
    expect(overloadReason({ loadPerCore: 50, swapUsedMb: 14_000, swapFreeMb: 10 }, { ...cfg, enabled: false }, false, RAM)).toBeNull();
    expect(overloadReason({ loadPerCore: 50 }, undefined, false, RAM)).toBeNull();
  });

  it("reads macOS and Linux swap", () => {
    expect(parseDarwinSwap("total = 14336.00M  used = 13400.25M  free = 935.75M  (encrypted)")).toEqual({ usedMb: 13400.25, freeMb: 935.75 });
    expect(parseDarwinSwap("total = 0.00M  used = 0.00M  free = 0.00M  (encrypted)")).toEqual({ usedMb: 0, freeMb: 0 });
    expect(parseLinuxSwap("MemTotal: 1 kB\nSwapTotal:     2097152 kB\nSwapFree:      1048576 kB\n")).toEqual({ usedMb: 1024, freeMb: 1024 });
  });

  it("tells its listeners each change once, and keeps the last state when a reading fails", async () => {
    const readings: Array<LoadReading | Error> = [{ loadPerCore: 1 }, { loadPerCore: 30 }, { loadPerCore: 31 }, new Error("sysctl hung"), { loadPerCore: 1 }];
    const changes: boolean[] = [];
    const gate = new LoadGate({
      config: () => cfg, ramMb: RAM,
      read: async () => { const r = readings.shift()!; if (r instanceof Error) throw r; return r; },
      onChange: (o) => changes.push(o),
    });
    await gate.sample();
    expect(gate.overloaded()).toBeNull();
    await gate.sample();
    expect(gate.overloaded()).toMatch(/load 30\.0/);
    await gate.sample();
    await gate.sample(); // failed read: still overloaded
    expect(gate.overloaded()).not.toBeNull();
    await gate.sample();
    expect(gate.overloaded()).toBeNull();
    expect(changes).toEqual([true, false]);
  });
});

describe("load gate: sub-sessions", () => {
  let dir = "";
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "tomo-loadgate-")); });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("puts off a task's own turns under load, lets the owner's message through, and resumes when the load comes down", async () => {
    let reason: string | null = null;
    const h = subsessionHarness({
      path: join(dir, "subsessions.json"),
      cfg: { ownerMessages: "direct" },
      onTurn: (turn, hh) => {
        hh.service.noteToolUse(turn.key);
        // Waits for something external after each turn: no continue of its own.
        hh.cron.set(turn.key, 1);
        return { ok: true };
      },
      deps: { overloaded: () => reason },
    });
    h.service.start();
    // Overloaded before it starts: no slot is handed out.
    reason = "load 30.0 per core (limit 4)";
    const t = spawnTask(h, { title: "build", brief: "b" });
    await flush();
    expect(h.turns).toHaveLength(0);
    expect(h.store.get(t.id)?.status).toBe("queued");

    // The load comes down: it starts.
    reason = null;
    h.service.loadRecovered();
    await flush();
    expect(h.turns).toHaveLength(1);
    expect(h.store.get(t.id)).toMatchObject({ status: "waiting", waitingOn: "external" });

    // Overloaded again: its check-back fires, but its own turn waits.
    reason = "swap 13400 MB used, 900 MB free (limit 1024 MB)";
    h.cron.delete(t.sessionKey);
    expect(h.service.onCronFire(t.sessionKey, "check CI")).toBe(true);
    await flush();
    expect(h.turns).toHaveLength(1);

    // The owner writes to it: that turn runs, load or not, and carries the check-back too.
    expect(h.service.ownerMessage("dm:owner", t.id, "how is it going?").ok).toBe(true);
    await flush();
    // (It said nothing back, so the harness retries that owner turn too: owner input, so it runs as well.)
    expect(h.turns.length).toBeGreaterThanOrEqual(2);
    expect(h.turns[1]!.prompt).toContain("how is it going?");
    expect(h.turns[1]!.prompt).toContain("check CI");
  });

  it("an owner message that arrives during an owner turn of a held task is answered at once, load or not", async () => {
    let release: (() => void) | undefined;
    const h = subsessionHarness({
      path: join(dir, "subsessions.json"),
      cfg: { ownerMessages: "direct" },
      onTurn: async (turn, hh) => {
        hh.service.noteToolUse(turn.key);
        // Its answer to "second" takes a while; before that nothing is scheduled, so a continue is owed after each turn.
        if (turn.prompt.includes("second")) {
          await new Promise<void>((r) => { release = r; });
          // It then waits on something external: the driver stops after this turn.
          hh.cron.set(turn.key, 1);
        }
        return { ok: true };
      },
      deps: { overloaded: () => "load 30.0 per core (limit 4)" },
    });
    h.service.start();
    const t = spawnTask(h, { title: "build", brief: "b" });
    await flush();
    // The owner's message starts it past the load; its continue is then held.
    h.service.ownerMessage("dm:owner", t.id, "first");
    await flush();
    const held = h.turns.length;
    expect(h.turns.some((x) => x.prompt.includes("first"))).toBe(true);
    expect(h.turns.at(-1)!.prompt).not.toContain("subsession-continue");
    h.service.ownerMessage("dm:owner", t.id, "second");
    await vi.waitFor(() => expect(release).toBeDefined());
    expect(h.turns.length).toBe(held + 1);
    h.service.ownerMessage("dm:owner", t.id, "third");
    release!();
    await vi.waitFor(() => expect(h.turns.some((x) => x.prompt.includes("third"))).toBe(true));
  });

  it("a long hold does not count toward maxActiveHours: the held turn runs when the load comes down", async () => {
    let reason: string | null = null;
    let clock = Date.now();
    let calls = 0;
    const h = subsessionHarness({
      path: join(dir, "subsessions.json"),
      cfg: { ownerMessages: "direct", maxActiveHours: 1 },
      onTurn: (turn, hh) => {
        calls += 1;
        hh.service.noteToolUse(turn.key);
        if (calls === 2) hh.service.finish(turn.key, "done");
        return { ok: true };
      },
      deps: { overloaded: () => reason, now: () => clock },
    });
    h.service.start();
    reason = null;
    const t = spawnTask(h, { title: "build", brief: "b" });
    // Overloaded before its continue: held for three hours.
    reason = "load 30.0 per core (limit 4)";
    await flush();
    expect(h.turns).toHaveLength(1);
    clock += 3 * 3_600_000;
    reason = null;
    h.service.loadRecovered();
    await flush();
    expect(h.turns).toHaveLength(2);
    expect(h.store.get(t.id)?.status).toBe("finished");
  });

  it("resumes a held turn once the load is back down", async () => {
    let reason: string | null = null;
    let calls = 0;
    const h = subsessionHarness({
      path: join(dir, "subsessions.json"),
      cfg: { ownerMessages: "direct" },
      onTurn: (turn, hh) => {
        calls += 1;
        hh.service.noteToolUse(turn.key);
        if (calls === 1) hh.cron.set(turn.key, 1);
        else hh.service.finish(turn.key, "done");
        return { ok: true };
      },
      deps: { overloaded: () => reason },
    });
    h.service.start();
    const t = spawnTask(h, { title: "build", brief: "b" });
    await flush();
    expect(h.turns).toHaveLength(1);
    reason = "load 30.0 per core (limit 4)";
    h.cron.delete(t.sessionKey);
    h.service.onCronFire(t.sessionKey, "check CI");
    await flush();
    expect(h.turns).toHaveLength(1);
    reason = null;
    h.service.loadRecovered();
    await flush();
    expect(h.turns).toHaveLength(2);
    expect(h.store.get(t.id)?.status).toBe("finished");
  });
});

describe("load gate: cron", () => {
  let dir = "";
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "tomo-loadgate-cron-")); });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("holds only recurring runs on the owner's sessions, and only for half their staleness window", () => {
    const now = Date.now();
    const base = { id: "j", name: "j", enabled: true, message: "m", createdAt: 0, lastRunAt: null, lastStatus: null };
    const hourly = { ...base, schedule: { kind: "every" as const, everyMs: 3_600_000 }, sessionKey: "dm:owner", deleteAfterRun: false };
    expect(loadDeferrable({ ...hourly, nextRunAt: now - 60_000 }, now)).toBe(true);
    // Half of its 30-minute window passed: it runs, load or not.
    expect(loadDeferrable({ ...hourly, nextRunAt: now - 16 * 60_000 }, now)).toBe(false);
    // A reminder never waits.
    expect(loadDeferrable({ ...base, schedule: { kind: "at", at: new Date(now).toISOString() }, sessionKey: "dm:owner", deleteAfterRun: true, nextRunAt: now - 1_000 }, now)).toBe(false);
    // A sub-session's check-back passes here (its own gate holds the turn).
    expect(loadDeferrable({ ...hourly, sessionKey: "task:s3", nextRunAt: now - 1_000 }, now)).toBe(false);
    // Weekly ("always catch up"): held at most LOAD_DEFER_MAX_MS.
    const weekly = { ...hourly, schedule: { kind: "every" as const, everyMs: 7 * 86_400_000 } };
    expect(loadDeferrable({ ...weekly, nextRunAt: now - 60_000 }, now)).toBe(true);
    expect(loadDeferrable({ ...weekly, nextRunAt: now - LOAD_DEFER_MAX_MS - 1 }, now)).toBe(false);
  });

  it("under load, a due recurring run waits and a due reminder fires; both run once the load is down", async () => {
    const path = join(dir, "data", "tomo.db");
    const store = new CronStore(path);
    addEvery(store, { name: "daily-triage", everyMs: 3_600_000 });
    addAt(store, -1_000, { name: "remind" });
    makeJobsDue(path);
    const fired: string[] = [];
    const agent = { handleCronMessage: vi.fn(async (msg: string) => { fired.push(msg); return true; }) } as unknown as Agent;
    let reason: string | null = "load 30.0 per core (limit 4)";
    const scheduler = new CronScheduler(agent, store);
    scheduler.setLoadGate({ overloaded: () => reason });
    await tick(scheduler);
    expect(fired).toHaveLength(1);
    expect(fired[0]).toContain("remind");
    reason = null;
    await tick(scheduler);
    expect(fired).toHaveLength(2);
    expect(fired[1]).toContain("daily-triage");
  });

  it("a held run is not skipped as stale when the next poll comes after its window", async () => {
    const path = join(dir, "data", "tomo.db");
    const store = new CronStore(path);
    addEvery(store, { name: "short-window", everyMs: 3_600_000, staleAfterMs: 10_000 });
    makeJobsDue(path);
    const fired: string[] = [];
    const agent = { handleCronMessage: vi.fn(async (msg: string) => { fired.push(msg); return true; }) } as unknown as Agent;
    let reason: string | null = "load 30.0 per core (limit 4)";
    const scheduler = new CronScheduler(agent, store);
    scheduler.setLoadGate({ overloaded: () => reason });
    await tick(scheduler);
    expect(fired).toHaveLength(0);
    // The next poll is late: the run is now past its whole 10 s window.
    editJobs(path, (jobs) => { for (const j of jobs) j.nextRunAt = Date.now() - 20_000; });
    reason = null;
    await tick(scheduler);
    expect(fired).toHaveLength(1);
    expect(store.list()[0]!.lastSkippedAt ?? null).toBeNull();
  });
});
