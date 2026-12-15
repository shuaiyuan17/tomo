import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BASELINE_MAX_MS, classify, MachineMonitor, SHARE_MS, SPAN_MS, STEP_MS, TOP_PROCESSES, WARMUP_MS, type MachineMonitorOptions } from "../src/machine/monitor.js";
import type { ProcessSample } from "../src/machine/parse.js";
import { Deadline, READ_TIMEOUT_MS, systemSource, type MachineSource } from "../src/machine/source.js";

const DAEMON = 100, WEB = 101;
const proc = (pid: number, ppid: number, name: string, cpuMs = 0, rssBytes = 1000): ProcessSample => ({ pid, ppid, name, cpuMs, rssBytes });

/** A source whose clock and figures the test moves by hand. */
function setup(over: Partial<MachineSource> = {}, options: Partial<MachineMonitorOptions> = {}) {
  const state = { time: 1_000_000, /** The wall clock's lead over the steady one. */ wall: 0, busy: 0, total: 0, processes: [] as ProcessSample[] | null, processReads: 0, memoryReads: 0, waits: [] as number[] };
  const source: MachineSource = {
    platform: "macos",
    cpuTimes: async () => ({ busy: state.busy, total: state.total, cores: 4 }),
    load: () => [1, 2, 3], uptimeSeconds: () => 60,
    memory: async () => { state.memoryReads++; return { totalBytes: 1000, usedBytes: 250 }; },
    strain: async () => ({ swap: { totalBytes: 10, usedBytes: 5 }, pressure: "normal" }),
    processes: async () => { state.processReads++; return state.processes; },
    volume: async () => ({ device: "1", mountName: "", totalBytes: 100, usedBytes: 40, freeBytes: 60 }),
    ...over,
  };
  const advance = (ms: number, busyShare = 0) => { state.time += ms; state.total += ms * 4; state.busy += ms * 4 * busyShare; };
  const monitor = new MachineMonitor({ source, daemonPid: DAEMON, webPid: WEB, paths: [], now: () => state.time + state.wall, monotonic: () => state.time,
    wait: async (ms) => { state.waits.push(ms); advance(ms, 0.5); }, ...options });
  return { state, monitor, advance };
}

describe("MachineMonitor.view", () => {
  it("measures use between two readings: a pair for the first request, the last one after that", async () => {
    const list = [proc(1, 0, "init"), proc(50, 1, "hot", 9_000_000)];
    const { state, monitor, advance } = setup({ processes: async () => list.map((sample) => ({ ...sample })) });
    expect((await monitor.view()).cpu).toEqual({ percent: 50, cores: 4 });
    expect(state.waits).toEqual([WARMUP_MS]);
    advance(5_000, 0.25);
    list[1]!.cpuMs += 5_000;
    const second = await monitor.view();
    expect(state.waits).toHaveLength(1);
    expect(second.cpu.percent).toBe(25);
    // One whole core of four for 5 s, however much it had used before.
    expect(second.processes!.find((row) => row.pid === 50)!.cpuPercent).toBe(25);
    advance(BASELINE_MAX_MS + 1);
    await monitor.view();
    expect(state.waits).toHaveLength(2);
  });

  it("counts a new or reused pid from zero, not against the process that had it", async () => {
    let list = [proc(1, 0, "init"), { ...proc(50, 1, "old", 60_000), startedAt: "a" }];
    const { monitor, advance } = setup({ processes: async () => list }, { wait: async () => {} });
    await monitor.view(); // Baseline; no time has passed, so nothing can be said of processes yet.
    advance(5_000);
    list = [proc(1, 0, "init"), { ...proc(50, 1, "new", 62_000), startedAt: "b" }, proc(51, 1, "fresh", 1_000)];
    const rows = (await monitor.view()).processes!;
    expect(rows.map((row) => [row.name, row.cpuPercent])).toEqual([["new", 100], ["fresh", 5], ["init", 0]]);
  });

  it("shares one reading between viewers, at once or a moment apart", async () => {
    const { state, monitor, advance } = setup();
    state.processes = [proc(1, 0, "init")];
    const [a, b] = await Promise.all([monitor.view(), monitor.view()]);
    expect(a).toBe(b);
    const reads = state.processReads;
    advance(SHARE_MS - 1);
    expect(await monitor.view()).toBe(a);
    expect(state.processReads).toBe(reads);
    advance(1);
    expect(await monitor.view()).not.toBe(a);
  });

  it("leaves out only what cannot be read", async () => {
    const fail = async () => { throw new Error("gone"); };
    const { monitor } = setup({ cpuTimes: async () => null, load: () => null, uptimeSeconds: () => null, memory: fail, strain: fail, processes: fail, volume: fail },
      { paths: [{ role: "backup", path: "/Volumes/Gone/backups" }], sessions: fail });
    expect(await monitor.view()).toMatchObject({
      cpu: { percent: null, cores: null }, memory: { totalBytes: null, usedBytes: null, pressure: null }, swap: null, load: null, uptimeSeconds: null,
      processes: null, tomo: null, history: { points: [] },
      volumes: [{ roles: ["system"], totalBytes: null }, { name: null, roles: ["backup"], totalBytes: null, freeBytes: null }],
    });
  });

  it("after a process list that could not be read, compares the next with the last good one", async () => {
    let list: ProcessSample[] | null = [proc(1, 0, "init")];
    const { monitor, advance } = setup({ processes: async () => list }, { wait: async () => {} });
    await monitor.view();
    advance(5_000); list = null;
    expect((await monitor.view()).processes).toBeNull();
    advance(5_000); list = [proc(1, 0, "init", 10_000)];
    expect((await monitor.view()).processes).toMatchObject([{ pid: 1, cpuPercent: 25 }]);
  });

  it("adds up Tomo's small shares before rounding them", async () => {
    const tree = (cpuMs: number) => [proc(DAEMON, 1, "node"), ...Array.from({ length: 40 }, (_, i) => proc(200 + i, DAEMON, "sh", cpuMs))];
    let list = tree(0);
    const { monitor, advance } = setup({ processes: async () => list }, { wait: async () => {} });
    await monitor.view();
    advance(10_000); list = tree(16); // 0.04% of the machine each.
    const view = await monitor.view();
    expect(view.processes!.every((row) => row.cpuPercent === 0)).toBe(true);
    expect(view.tomo!.cpuPercent).toBe(1.6);
  });

  it("lists each volume once, with everything kept on it", async () => {
    const { monitor } = setup({ volume: async (path) => path.startsWith("/ext") ? { device: "2", mountName: "Archive", totalBytes: 9, usedBytes: 4, freeBytes: 5 }
      : { device: "1", mountName: "", totalBytes: 100, usedBytes: 40, freeBytes: 60 } },
    { paths: [{ role: "data", path: "/home/.tomo" }, { role: "workspace", path: "/ext/ws" }, { role: "backup", path: "/ext/backups" }] });
    expect((await monitor.view()).volumes.map(({ name, roles }) => ({ name, roles }))).toEqual([
      { name: null, roles: ["system", "data"] }, { name: "Archive", roles: ["workspace", "backup"] }]);
  });

  it("keeps the busiest by CPU and by memory, adds up Tomo's, and names the conversation of a whole subtree", async () => {
    const crowd = Array.from({ length: 30 }, (_, i) => proc(200 + i, 1, `p${i}`, 0, 5_000 + i));
    const before = [proc(1, 0, "init"), proc(DAEMON, 1, "node"), proc(WEB, DAEMON, "node"), proc(110, DAEMON, "claude", 0, 10), proc(111, 110, "cc", 0, 10), proc(900, 1, "claude", 0, 1), ...crowd];
    let list = before;
    const asked: number[][] = [];
    const { monitor, advance } = setup({ processes: async () => list }, { wait: async () => {},
      sessions: async (pids) => { asked.push([...pids]); return new Map([[110, { kind: "task", taskId: "s1", title: "Build" }]]); } });
    await monitor.view();
    advance(10_000);
    list = [...before.map((sample) => sample.pid === 111 ? { ...sample, cpuMs: 20_000 } : sample), proc(999, WEB, "ps", 10_000)];
    const view = await monitor.view();
    expect(view.processes![0]).toEqual({ pid: 111, name: "cc", cpuPercent: 50, memoryBytes: 10, kind: "helper", session: { kind: "task", taskId: "s1", title: "Build" } });
    expect(view.processes!.length).toBeLessThanOrEqual(TOP_PROCESSES * 2);
    expect(view.processes!.some((row) => row.name === "p29")).toBe(true);
    // The tool that takes the reading is not part of it.
    expect(view.processes!.some((row) => row.name === "ps")).toBe(false);
    expect(view.tomo).toEqual({ cpuPercent: 50, memoryBytes: 2_020, count: 4 });
    expect(asked.at(-1)).toEqual([110]);
  });
});

describe("classify", () => {
  it("goes by the tree under the daemon, never by a name elsewhere", () => {
    const { kinds } = classify([proc(1, 0, "launchd"), proc(DAEMON, 1, "node"), proc(WEB, DAEMON, "node"), proc(110, DAEMON, "claude"), proc(111, 110, "codex"),
      proc(112, 110, "zsh"), proc(113, DAEMON, "imsg"), proc(900, 1, "claude"), proc(901, 1, "node")], DAEMON, WEB);
    expect([...kinds].sort((a, b) => a[0] - b[0])).toEqual([[DAEMON, "daemon"], [WEB, "web"], [110, "claude"], [111, "codex"], [112, "helper"], [113, "channel"]]);
  });
  it("finds nothing when the daemon is not in the list", () => {
    expect(classify([proc(5, DAEMON, "claude")], DAEMON, WEB).kinds.size).toBe(0);
  });
});

describe("the hour's curve", () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it("takes one light reading a minute with nobody looking: never processes or disks", async () => {
    const { state, monitor, advance } = setup({ volume: async () => { throw new Error("not while idle"); } });
    monitor.start(); monitor.start();
    for (let i = 0; i < 3; i++) { advance(STEP_MS, 0.1 * (i + 1)); await vi.advanceTimersByTimeAsync(STEP_MS); }
    expect(state.memoryReads).toBe(3);
    expect(state.processReads).toBe(0);
    monitor.stop();
    await vi.advanceTimersByTimeAsync(STEP_MS * 5);
    expect(state.memoryReads).toBe(3);
    const { history } = await monitor.view();
    expect(history.points.map((point) => [point.cpuPercent, point.memoryPercent])).toEqual([[10, 25], [20, 25], [30, 25]]);
  });

  it("holds an hour, and drops points a clock set back would leave in the future", async () => {
    const { state, monitor, advance } = setup();
    for (let i = 0; i < 70; i++) { advance(STEP_MS); await monitor.record(); }
    const { points } = (await monitor.view()).history;
    expect(points.length).toBeLessThanOrEqual(SPAN_MS / STEP_MS);
    expect(points.length).toBeGreaterThanOrEqual(SPAN_MS / STEP_MS - 1);
    state.wall = -30 * STEP_MS;
    advance(SHARE_MS);
    await monitor.record();
    const after = (await monitor.view()).history.points.map((point) => point.at);
    expect(after).toEqual([...after].sort((a, b) => a - b));
    expect(Math.max(...after)).toBeLessThanOrEqual(state.time + state.wall);
  });
});

describe("Deadline", () => {
  it("gives up on a call that hangs, and does not start it again while it does", async () => {
    let calls = 0;
    const deadline = new Deadline(5);
    const hang = () => { calls++; return new Promise<null>(() => {}); };
    expect(await deadline.run("disk", hang)).toBeNull();
    expect(await deadline.run("disk", hang)).toBeNull();
    expect(calls).toBe(1);
    expect(await deadline.run("other", async () => 1)).toBe(1);
    expect(await deadline.run("other", async () => 2)).toBe(2);
  });
  it("gives two askers at once the same answer", async () => {
    const deadline = new Deadline(1_000);
    expect(await Promise.all([deadline.run("x", async () => 1), deadline.run("x", async () => 2)])).toEqual([1, 1]);
  });
  it("shows the figures without names when the conversations cannot be looked up in time", async () => {
    vi.useFakeTimers();
    try {
      const list = [proc(DAEMON, 1, "node"), proc(110, DAEMON, "claude")];
      const { monitor, advance } = setup({ processes: async () => list }, { wait: async () => { advance(1_000); }, sessions: () => new Promise(() => {}) });
      const view = monitor.view();
      await vi.advanceTimersByTimeAsync(READ_TIMEOUT_MS);
      expect((await view).processes).toMatchObject([{ session: null }, { session: null }]);
    } finally { vi.useRealTimers(); }
  });
});

describe("systemSource", () => {
  // Whatever this runs on (macOS at a desk, Linux in CI): the real tools and the real /proc.
  it.runIf(process.platform === "darwin" || process.platform === "linux")("reads this machine", async () => {
    const source = systemSource();
    const [memory, processes, volume] = await Promise.all([source.memory(), source.processes(), source.volume(tmpdir())]);
    expect((await source.cpuTimes())!.cores).toBeGreaterThan(0);
    expect(memory!.usedBytes).toBeGreaterThan(0);
    expect(memory!.usedBytes).toBeLessThanOrEqual(memory!.totalBytes);
    const self = processes!.find((sample) => sample.pid === process.pid)!;
    expect(self.ppid).toBe(process.ppid);
    expect(self.rssBytes).toBeGreaterThan(1024 * 1024);
    expect(self.cpuMs).toBeGreaterThan(0);
    expect(volume!.totalBytes).toBeGreaterThan(volume!.freeBytes);
    expect(await source.volume(join(tmpdir(), "no-such-folder-here"))).toBeNull();
  });

  it("reads a /proc, over a process that has just ended", async () => {
    const root = mkdtempSync(join(tmpdir(), "tomo-proc-"));
    try {
      for (const dir of ["1", "2", "self", "pressure"]) mkdirSync(join(root, dir));
      writeFileSync(join(root, "1", "stat"), "1 (init) S 0 1 1 0 -1 0 0 0 0 0 10 0 0 0 20 0 1 0 5 0 2 0");
      writeFileSync(join(root, "self", "smaps"), "KernelPageSize:       64 kB\n");
      writeFileSync(join(root, "meminfo"), "MemTotal: 100 kB\nMemAvailable: 40 kB\nSwapTotal: 8 kB\nSwapFree: 6 kB\n");
      const source = systemSource("linux", root);
      expect(await source.processes()).toEqual([{ pid: 1, ppid: 0, name: "init", cpuMs: 100, rssBytes: 2 * 65536, startedAt: "5" }]);
      expect(await source.memory()).toEqual({ totalBytes: 102_400, usedBytes: 61_440 });
      // A kernel without pressure figures still gives its swap.
      expect(await source.strain()).toEqual({ swap: { totalBytes: 8192, usedBytes: 2048 }, pressure: null });
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it("says nothing it does not know on another system", async () => {
    const source = systemSource("win32");
    expect([source.platform, source.load(), await source.memory(), await source.processes()]).toEqual(["other", null, null, null]);
  });
});
