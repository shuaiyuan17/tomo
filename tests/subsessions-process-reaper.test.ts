import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  TaskProcessReaper, parseDarwinPs, selectVictims, systemReaperIo, taskIdInSimulatorName,
  type ProcEntry, type ReaperIo, type SimulatorEntry,
} from "../src/agent/subsessions/process-reaper.js";
import { flush, spawnTask, subsessionHarness } from "./helpers/subsession-harness.js";

const isAlive = (pid: number): boolean => {
  try { process.kill(pid, 0); return true; } catch { return false; }
};

/** Start `sleep 600` under a shell that exits at once (an orphan, like a backgrounded script), tagged `key`. */
function orphanSleep(key: string | undefined): Promise<number> {
  return new Promise((resolve, reject) => {
    const env = { ...process.env };
    delete env.TOMO_SESSION_KEY;
    if (key) env.TOMO_SESSION_KEY = key;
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
  it("reads the tag from the environment only, never from an argument that spells it", () => {
    const args = [
      "  10     1 /bin/sleep 600",
      "  11     1 grep TOMO_SESSION_KEY=task:s5",
      "  12     1 /bin/zsh",
    ].join("\n");
    const env = [
      "  10     1 /bin/sleep 600 HOME=/x TOMO_SESSION_KEY=task:s5 TOMO_DAEMON_PID=9",
      "  11     1 grep TOMO_SESSION_KEY=task:s5 HOME=/x",
      "  12     1 /bin/zsh HOME=/x TOMO_SESSION_KEY=dm:owner",
    ].join("\n");
    expect(parseDarwinPs(args, env)).toEqual([
      { pid: 10, ppid: 1, sessionKey: "task:s5" },
      { pid: 11, ppid: 1 },
      { pid: 12, ppid: 1, sessionKey: "dm:owner" },
    ]);
  });

  it("never picks this process, its ancestors, its direct children, other tasks, the owner's DM session or untagged processes", () => {
    const self = 100;
    const procs: ProcEntry[] = [
      { pid: 50, ppid: 1, sessionKey: "task:s5" }, // our ancestor (a daemon started from s5's shell)
      { pid: self, ppid: 50, sessionKey: "task:s5" },
      { pid: 101, ppid: self, sessionKey: "task:s5" }, // the session's own CLI
      { pid: 102, ppid: 101, sessionKey: "task:s5" }, // a shell it started
      { pid: 103, ppid: 1, sessionKey: "task:s5" }, // an orphaned background script
      { pid: 104, ppid: 1, sessionKey: "task:s6" }, // another task, still working
      { pid: 105, ppid: 1, sessionKey: "dm:owner" },
      { pid: 106, ppid: 1 }, // the owner's own process, a CI runner
      { pid: 1, ppid: 0, sessionKey: "task:s5" },
    ];
    const victims = selectVictims(procs, self, (id) => id === "s5");
    expect(victims.map((v) => v.pid).sort()).toEqual([102, 103]);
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
    };
    const result = await new TaskProcessReaper(io, 0).reap((id) => id === "s85", "test");
    expect(shut).toEqual(["A"]);
    expect(result.simulators).toEqual([{ udid: "A", name: "Tomo s85 iPhone", task: "s85" }]);
  });

  it("SIGKILLs what survives SIGTERM, and spares a process whose task was reopened meanwhile", async () => {
    const signals: Array<[number, string]> = [];
    let ended = new Set(["s1", "s2"]);
    const procs: ProcEntry[] = [{ pid: 501, ppid: 1, sessionKey: "task:s1" }, { pid: 502, ppid: 1, sessionKey: "task:s2" }];
    const io: ReaperIo = {
      listProcesses: async () => procs,
      kill: (pid, sig) => { signals.push([pid, sig]); return true; },
      listBootedSimulators: async () => [],
      shutdownSimulator: async () => {},
      sleep: async () => { ended = new Set(["s1"]); },
      selfPid: 9,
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
  const io: ReaperIo = {
    ...systemReaperIo,
    listProcesses: async () => (await systemReaperIo.listProcesses()).filter((p) => ours.has(p.pid)),
    listBootedSimulators: async () => [],
    selfPid: process.pid,
  };

  it("stops an ended task's orphaned background process, and leaves another task's and an untagged one", async () => {
    const id = `s${900000 + Math.floor(Math.random() * 99999)}`;
    const victim = await orphanSleep(`task:${id}`);
    const other = await orphanSleep("task:s1");
    const plain = await orphanSleep(undefined);
    for (const p of [victim, other, plain]) ours.add(p);
    expect(isAlive(victim)).toBe(true);
    const result = await new TaskProcessReaper(io, 200).reap((t) => t === id, "test");
    expect(result.killed).toEqual([{ pid: victim, task: id }]);
    // Reaped by its new parent once it exits; poll briefly.
    for (let i = 0; i < 50 && isAlive(victim); i++) await new Promise((r) => setTimeout(r, 50));
    expect(isAlive(victim)).toBe(false);
    expect(isAlive(other)).toBe(true);
    expect(isAlive(plain)).toBe(true);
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
    const calls: Array<{ reason: string; isEnded: (id: string) => boolean }> = [];
    let duringTurn: boolean | undefined;
    const h = subsessionHarness({
      path: join(dir, "subsessions.json"),
      cfg: { ownerMessages: "direct", maxRunning: 2 },
      onTurn: (turn, hh) => {
        hh.service.noteToolUse(turn.key);
        if (turn.key === "task:s1") {
          hh.service.finish(turn.key, "done");
          // Finished, but its turn is still running: not ended yet.
          duringTurn = calls.at(-1)?.isEnded("s1");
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
    expect(last!.isEnded("s1")).toBe(true);
    expect(last!.isEnded("s2")).toBe(false);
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
