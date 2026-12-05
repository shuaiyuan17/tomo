import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  TaskProcessReaper, parseDarwinPs, selectVictims, systemReaperIoFor, taskIdInSimulatorName,
  type ProcEntry, type ReaperIo, type SimulatorEntry,
} from "../src/agent/subsessions/process-reaper.js";

const HOME = "/tmp/tomo-reaper-test-home";
import { flush, spawnTask, subsessionHarness } from "./helpers/subsession-harness.js";

const isAlive = (pid: number): boolean => {
  try { process.kill(pid, 0); return true; } catch { return false; }
};

/** Start `sleep 600` under a shell that exits at once (an orphan, like a backgrounded script), tagged `key`. */
function orphanSleep(key: string | undefined, home = HOME): Promise<number> {
  return new Promise((resolve, reject) => {
    const env = { ...process.env };
    delete env.TOMO_SESSION_KEY;
    delete env.TOMO_SESSION_HOME;
    delete env.TOMO_DAEMON_PID;
    if (key) Object.assign(env, { TOMO_SESSION_KEY: key, TOMO_SESSION_HOME: home, TOMO_DAEMON_PID: "1" });
    const sh = spawn("/bin/sh", ["-c", "sleep 600 >/dev/null 2>&1 & echo $!"], { env, stdio: ["ignore", "pipe", "ignore"] });
    let out = "";
    sh.stdout.on("data", (d) => { out += String(d); });
    sh.on("error", reject);
    sh.on("close", () => {
      const pid = Number(out.trim());
      if (Number.isInteger(pid) && pid > 1) resolve(pid);
      else reject(new Error(`no pid: ${out}`));
    });
  });
}

const realProcs = process.platform === "darwin" || process.platform === "linux";

describe("process reaper: matching", () => {
  it("reads the tag from the environment only, never from an argument that spells it, nor from a process whose arguments changed", () => {
    const T = "Thu Dec  4 21:05:10 2026";
    const tags = `TOMO_SESSION_KEY=task:s5 TOMO_SESSION_HOME=${HOME} TOMO_DAEMON_PID=9`;
    const before = [
      `  10     1 ${T} /bin/sleep 600`,
      `  11     1 ${T} grep TOMO_SESSION_KEY=task:s5`,
      `  12     1 ${T} /bin/zsh`,
      `  13     1 ${T} /bin/sh -c x`,
    ].join("\n");
    const env = [
      `  10     1 ${T} /bin/sleep 600 HOME=/x ${tags}`,
      `  11     1 ${T} grep TOMO_SESSION_KEY=task:s5 HOME=/x`,
      `  12     1 ${T} /bin/zsh HOME=/x TOMO_SESSION_KEY=dm:owner`,
      `  13     1 ${T} /bin/sh -c x ${tags}`,
    ].join("\n");
    const after = before.replace("/bin/sh -c x", "/bin/sh -c x TOMO_SESSION_KEY=task:s5");
    expect(parseDarwinPs(before, env, after)).toEqual([
      { pid: 10, ppid: 1, started: T, sessionKey: "task:s5", home: HOME, daemonPid: true },
      { pid: 11, ppid: 1, started: T },
      { pid: 12, ppid: 1, started: T, sessionKey: "dm:owner" },
      { pid: 13, ppid: 1, started: T },
    ]);
  });

  it("never picks this process, its ancestors, its direct children, other tasks, the owner's DM session or untagged processes", () => {
    const self = 100;
    const tag = (key: string, home = HOME): Partial<ProcEntry> => ({ sessionKey: key, home, daemonPid: true });
    const procs: ProcEntry[] = [
      { pid: 50, ppid: 1, ...tag("task:s5") }, // our ancestor (a daemon started from s5's shell)
      { pid: self, ppid: 50, ...tag("task:s5") },
      { pid: 101, ppid: self, ...tag("task:s5") }, // the session's own CLI
      { pid: 102, ppid: 101, ...tag("task:s5") }, // a shell it started
      { pid: 103, ppid: 1, ...tag("task:s5") }, // an orphaned background script
      { pid: 104, ppid: 1, ...tag("task:s6") }, // another task, still working
      { pid: 105, ppid: 1, ...tag("dm:owner") },
      { pid: 106, ppid: 1 }, // the owner's own process, a CI runner
      { pid: 107, ppid: 1, ...tag("task:s5", "/other/tomo") }, // another installation's s5
      { pid: 108, ppid: 1, sessionKey: "task:s5", home: HOME }, // no TOMO_DAEMON_PID: not a session's
      { pid: 1, ppid: 0, ...tag("task:s5") },
    ];
    const asked: string[] = [];
    const victims = selectVictims(procs, self, HOME, (id) => { asked.push(id); return id === "s5"; });
    expect(victims.map((v) => v.pid).sort()).toEqual([102, 103]);
    // Once per task per pass.
    expect(asked.sort()).toEqual(["s5", "s6"]);
  });

  it("matches simulators named for a task by the convention, and nothing else", () => {
    expect(taskIdInSimulatorName("Tomo s85 iPhone")).toBe("s85");
    expect(taskIdInSimulatorName("tomo-s7 iPad")).toBe("s7");
    expect(taskIdInSimulatorName("iPhone 16s")).toBeUndefined();
    expect(taskIdInSimulatorName("iPhone 17 Pro")).toBeUndefined();
    expect(taskIdInSimulatorName("Tomo s85x")).toBeUndefined();
    expect(taskIdInSimulatorName("Atomos s3")).toBeUndefined();
  });

  it("shuts down only the simulators of ended tasks", async () => {
    const shut: string[] = [];
    const sims: SimulatorEntry[] = [
      { udid: "A", name: "Tomo s85 iPhone" },
      { udid: "B", name: "Tomo s86 iPhone" },
      { udid: "C", name: "iPhone 17 Pro" },
    ];
    const io: ReaperIo = {
      listProcesses: async () => [],
      kill: () => false,
      listBootedSimulators: async () => sims,
      shutdownSimulator: async (udid) => { shut.push(udid); },
      sleep: async () => {},
      selfPid: process.pid,
      home: HOME,
    };
    const result = await new TaskProcessReaper(io, 0).reap((id, what) => id === "s85" && what === "simulator", "test");
    expect(shut).toEqual(["A"]);
    expect(result.simulators).toEqual([{ udid: "A", name: "Tomo s85 iPhone", task: "s85" }]);
  });

  it("re-checks each pid right before each signal: SIGKILLs what survives SIGTERM, spares a reopened task and a reused pid", async () => {
    const signals: Array<[number, string]> = [];
    let ended = new Set(["s1", "s2", "s3"]);
    const t = (key: string, started = "A"): ProcEntry => ({ pid: 0, ppid: 1, started, sessionKey: key, home: HOME, daemonPid: true });
    let procs: ProcEntry[] = [{ ...t("task:s1"), pid: 501 }, { ...t("task:s2"), pid: 502 }, { ...t("task:s3"), pid: 503 }];
    let lists = 0;
    const io: ReaperIo = {
      listProcesses: async () => {
        lists += 1;
        // Between the scan and the first signal, pid 503 ended and was reused by someone else.
        if (lists === 2) procs = procs.map((p) => (p.pid === 503 ? { ...p, started: "B" } : p));
        return procs;
      },
      kill: (pid, sig) => { signals.push([pid, sig]); return true; },
      listBootedSimulators: async () => [],
      shutdownSimulator: async () => {},
      sleep: async () => { ended = new Set(["s1"]); },
      selfPid: 9,
      home: HOME,
    };
    await new TaskProcessReaper(io, 0).reap((id) => ended.has(id), "test");
    expect(signals).toEqual([[501, "SIGTERM"], [502, "SIGTERM"], [501, "SIGKILL"]]);
  });
});

describe.skipIf(!realProcs)("process reaper: real processes", () => {
  const ours = new Set<number>();
  afterEach(() => {
    for (const pid of ours) { try { process.kill(pid, "SIGKILL"); } catch { /* gone */ } }
    ours.clear();
  });
  /** The machine's processes, narrowed to the ones this test started (so a real task's are never touched). */
  const machine = systemReaperIoFor(HOME);
  const io: ReaperIo = {
    ...machine,
    listProcesses: async (pids) => (await machine.listProcesses(pids)).filter((p) => ours.has(p.pid)),
    listBootedSimulators: async () => [],
    selfPid: process.pid,
  };

  it("stops an ended task's orphaned background process, and leaves another task's and an untagged one", async () => {
    const id = `s${900000 + Math.floor(Math.random() * 99999)}`;
    const victim = await orphanSleep(`task:${id}`);
    const other = await orphanSleep("task:s1");
    const plain = await orphanSleep(undefined);
    const elsewhere = await orphanSleep(`task:${id}`, "/other/tomo-home");
    for (const p of [victim, other, plain, elsewhere]) ours.add(p);
    expect(isAlive(victim)).toBe(true);
    const result = await new TaskProcessReaper(io, 200).reap((t) => t === id, "test");
    expect(result.killed).toEqual([{ pid: victim, task: id }]);
    // Reaped by its new parent once it exits; poll briefly.
    for (let i = 0; i < 50 && isAlive(victim); i++) await new Promise((r) => setTimeout(r, 50));
    expect(isAlive(victim)).toBe(false);
    expect(isAlive(other)).toBe(true);
    expect(isAlive(plain)).toBe(true);
    expect(isAlive(elsewhere)).toBe(true);
  }, 20_000);

  describe("through the sub-session service", () => {
    let dir = "";
    beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "tomo-reaper-")); });
    afterEach(() => rmSync(dir, { recursive: true, force: true }));

    it("a task that started `sleep 600` in the background and finished leaves nothing running", async () => {
      let bg = 0;
      let reaped: Promise<void> | undefined;
      let ended = false;
      const reaper = new TaskProcessReaper(io, 200);
      const h = subsessionHarness({
        path: join(dir, "subsessions.json"),
        cfg: { ownerMessages: "direct" },
        onTurn: async (turn, hh) => {
          hh.service.noteToolUse(turn.key);
          bg = await orphanSleep(turn.key);
          ours.add(bg);
          hh.service.finish(turn.key, "done");
          return { ok: true };
        },
        deps: { reapTaskProcesses: (isEnded, reason) => {
          reaped = reaper.request(isEnded, reason);
          if (reason.endsWith(" ended")) ended = true;
        } },
      });
      h.service.start();
      const t = spawnTask(h, { title: "build", brief: "b" });
      for (let i = 0; i < 100 && !ended; i++) { await flush(); await new Promise((r) => setTimeout(r, 50)); }
      expect(h.store.get(t.id)?.status).toBe("finished");
      expect(bg).toBeGreaterThan(1);
      await reaped;
      for (let i = 0; i < 50 && isAlive(bg); i++) await new Promise((r) => setTimeout(r, 50));
      expect(isAlive(bg)).toBe(false);
    }, 20_000);
  });
});

describe("process reaper: when the service asks", () => {
  let dir = "";
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "tomo-reaper-svc-")); });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("asks after a task's last turn ends, counting it ended only then; a working task is never ended", async () => {
    const calls: Array<{ reason: string; isEnded: (id: string, what: "process" | "simulator") => boolean }> = [];
    let duringTurn: boolean | undefined;
    const h = subsessionHarness({
      path: join(dir, "subsessions.json"),
      cfg: { ownerMessages: "direct", maxRunning: 2 },
      onTurn: (turn, hh) => {
        hh.service.noteToolUse(turn.key);
        if (turn.key === "task:s1") {
          hh.service.finish(turn.key, "done");
          // Finished, but its turn is still running: not ended yet.
          duringTurn = calls.at(-1)?.isEnded("s1", "process");
          return { ok: true };
        }
        return new Promise(() => {}); // s2 keeps working
      },
      deps: { reapTaskProcesses: (isEnded, reason) => { calls.push({ isEnded, reason }); } },
    });
    h.service.start();
    // The startup sweep asks too (what an earlier process left).
    expect(calls.map((c) => c.reason)).toContain("sweep");
    spawnTask(h, { title: "one", brief: "b" });
    spawnTask(h, { title: "two", brief: "b" });
    await flush();
    expect(duringTurn).not.toBe(true);
    const last = calls.find((c) => c.reason === "s1 ended");
    expect(last).toBeDefined();
    expect(last!.isEnded("s1", "process")).toBe(true);
    expect(last!.isEnded("s1", "simulator")).toBe(true);
    expect(last!.isEnded("s2", "process")).toBe(false);
    // An id never given out here is not this table's; a forgotten one counts for processes only.
    expect(last!.isEnded("s999", "process")).toBe(false);
  });

  it("asks when a task is cancelled", async () => {
    const reasons: string[] = [];
    const h = subsessionHarness({
      path: join(dir, "subsessions.json"),
      cfg: { ownerMessages: "direct" },
      onTurn: () => ({ ok: true }),
      deps: { reapTaskProcesses: (_isEnded, reason) => { reasons.push(reason); } },
    });
    h.service.start();
    const t = spawnTask(h, { title: "one", brief: "b" });
    await flush();
    await h.service.cancel(t.id, "not needed");
    await flush();
    expect(reasons.some((r) => r === `${t.id} cancelled` || r === `${t.id} ended`)).toBe(true);
  }, 20_000);
});
