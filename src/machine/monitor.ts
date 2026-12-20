import { performance } from "node:perf_hooks";
import type { WebMachine, WebMachinePoint, WebMachineProcess, WebMachineSession, WebMachineVolume, WebMachineVolumeRole } from "../web/protocol.js";
import type { CpuTimes, ProcessSample } from "./parse.js";
import { Deadline, type MachineSource, type VolumeSample } from "./source.js";

/**
 * What `GET /api/v1/machine` answers: the CPU, memory, disks and busiest
 * processes of the machine Tomo runs on.
 *
 * It lives in the web process, not the daemon, so nothing here can hold up a
 * conversation. Two rates:
 *
 * - With the page open, the browser asks every few seconds, and only a request
 *   reads the process list, swap and the disks. Nobody asking means none of
 *   that runs; several viewers share one reading (SHARE_MS).
 * - Always, once a minute (STEP_MS), the two figures of the hour's curve: CPU
 *   (a system call, or a line of /proc) and memory (one `vm_stat`, or one
 *   file of /proc). The curve is for "why was it slow ten minutes ago", which
 *   a curve that starts when the page opens cannot answer, and this costs a
 *   few ms a minute. Kept in memory only.
 */

/** One point of the curve a minute, for an hour. */
export const STEP_MS = 60_000;
export const SPAN_MS = 60 * 60_000;
/** A reading this fresh answers another request as it is. */
export const SHARE_MS = 2_000;
/** CPU use is the difference of two readings. Without one this recent, the first request takes two, WARMUP_MS apart. */
export const BASELINE_MAX_MS = 30_000;
export const WARMUP_MS = 1_000;
/** How many processes are kept by CPU, and as many by memory. */
export const TOP_PROCESSES = 10;

export interface MachineMonitorOptions {
  source: MachineSource;
  /** The daemon's pid and this web process's own: the roots everything of Tomo's is found from. */
  daemonPid: number;
  webPid: number;
  /** Folders whose disks matter to Tomo. One that cannot be read is listed as such. */
  paths: ReadonlyArray<{ role: Exclude<WebMachineVolumeRole, "system">; path: string }>;
  /** Which conversation each of these agent processes (the daemon's own children) runs. */
  sessions?: (pids: readonly number[]) => Promise<Map<number, WebMachineSession>>;
  now?: () => number;
  /** A clock that only runs forward, for intervals. */
  monotonic?: () => number;
  wait?: (ms: number) => Promise<void>;
}

interface ProcessReading { at: number; list: ProcessSample[] }
interface Reading { at: number; cpu: CpuTimes | null; processes: ProcessReading | null }

const clampPercent = (value: number) => Math.min(100, Math.max(0, Math.round(value * 10) / 10));
function cpuPercent(before: CpuTimes | null, after: CpuTimes | null): number | null {
  const total = (after?.total ?? 0) - (before?.total ?? 0);
  return before && after && total > 0 ? clampPercent(((after.busy - before.busy) / total) * 100) : null;
}

/** Tools this process runs to take the reading itself. */
const OWN_TOOLS = new Set(["ps", "sysctl", "vm_stat"]);
type Kind = NonNullable<WebMachineProcess["kind"]>;

/** What each process of Tomo's is, by its place in the tree under the daemon; a process absent here is not Tomo's. */
export function classify(samples: readonly ProcessSample[], daemonPid: number, webPid: number): { kinds: Map<number, Kind>; agentOf: Map<number, number> } {
  const children = new Map<number, ProcessSample[]>();
  for (const sample of samples) {
    const list = children.get(sample.ppid);
    if (list) list.push(sample); else children.set(sample.ppid, [sample]);
  }
  const kinds = new Map<number, Kind>();
  /** The daemon's own child each process is under. */
  const agentOf = new Map<number, number>();
  if (!samples.some((sample) => sample.pid === daemonPid)) return { kinds, agentOf };
  kinds.set(daemonPid, "daemon");
  const queue = (children.get(daemonPid) ?? []).map((sample) => ({ sample, agent: sample.pid }));
  for (let next = queue.pop(); next; next = queue.pop()) {
    const { sample, agent } = next;
    if (kinds.has(sample.pid)) continue;
    const name = sample.name.toLowerCase();
    kinds.set(sample.pid, sample.pid === webPid ? "web" : name === "claude" ? "claude" : /^codex\b/.test(name) ? "codex" : name === "imsg" ? "channel" : "helper");
    agentOf.set(sample.pid, agent);
    for (const child of children.get(sample.pid) ?? []) queue.push({ sample: child, agent });
  }
  return { kinds, agentOf };
}

const wait = (ms: number) => new Promise<void>((resolve) => { setTimeout(resolve, ms); });

export class MachineMonitor {
  private readonly now: () => number;
  private readonly monotonic: () => number;
  private timer?: ReturnType<typeof setInterval>;
  private points: WebMachinePoint[] = [];
  private minute: CpuTimes | null = null;
  private last?: Reading;
  private shared?: { at: number; value: WebMachine };
  private reading?: Promise<WebMachine>;
  private recording = false;
  private readonly labels = new Deadline();

  constructor(private readonly options: MachineMonitorOptions) {
    this.now = options.now ?? Date.now;
    this.monotonic = options.monotonic ?? (() => performance.now());
  }

  /** Begin the hour's curve. */
  start(): void {
    if (this.timer) return;
    void this.cpu().then((cpu) => { this.minute ??= cpu; });
    this.timer = setInterval(() => { void this.record(); }, STEP_MS);
    this.timer.unref();
  }
  stop(): void { clearInterval(this.timer); this.timer = undefined; }

  private cpu(): Promise<CpuTimes | null> { return this.options.source.cpuTimes().catch(() => null); }

  /** One point of the curve: CPU over the whole step, memory as it is now. */
  async record(): Promise<void> {
    if (this.recording) return;
    this.recording = true;
    try {
      const at = this.now(), cpu = await this.cpu();
      const point: WebMachinePoint = { at, cpuPercent: cpuPercent(this.minute, cpu), memoryPercent: null };
      this.minute = cpu;
      const memory = await this.options.source.memory().catch(() => null);
      if (memory) point.memoryPercent = clampPercent((memory.usedBytes / memory.totalBytes) * 100);
      // A clock set back would leave points of the "future": they go too.
      this.points = [...this.points.filter((old) => old.at > at - SPAN_MS && old.at < at), point];
    } finally { this.recording = false; }
  }

  view(): Promise<WebMachine> {
    if (this.shared && this.monotonic() - this.shared.at < SHARE_MS) return Promise.resolve(this.shared.value);
    this.reading ??= this.read().then((value) => { this.shared = { at: this.monotonic(), value }; return value; })
      .finally(() => { this.reading = undefined; });
    return this.reading;
  }

  private async sample(): Promise<Reading> {
    const at = this.monotonic(), cpu = await this.cpu();
    const list = await this.options.source.processes().catch(() => null);
    return { at, cpu, processes: list && { at: this.monotonic(), list } };
  }

  private async read(): Promise<WebMachine> {
    const { source } = this.options;
    let before = this.last;
    if (!before || this.monotonic() - before.at > BASELINE_MAX_MS) {
      before = await this.sample();
      await (this.options.wait ?? wait)(WARMUP_MS);
    }
    const [after, memory, strain, volumes] = await Promise.all([
      this.sample(), source.memory().catch(() => null), source.strain().catch(() => ({ swap: null, pressure: null })), this.volumes(),
    ]);
    // A list that could not be read this time leaves the last good one to compare the next with.
    this.last = { ...after, cpu: after.cpu ?? before.cpu, processes: after.processes ?? before.processes };
    const cores = after.cpu?.cores ?? null;
    const { processes, tomo } = await this.processes(before.processes, after.processes, cores ?? 1);
    const sampledAt = this.now();
    return {
      sampledAt, platform: source.platform,
      cpu: { percent: cpuPercent(before.cpu, after.cpu), cores },
      memory: { totalBytes: memory?.totalBytes ?? null, usedBytes: memory?.usedBytes ?? null, pressure: strain.pressure },
      swap: strain.swap, load: source.load(), uptimeSeconds: source.uptimeSeconds(),
      volumes, processes, tomo,
      history: { stepMs: STEP_MS, spanMs: SPAN_MS, points: this.points.filter((point) => point.at > sampledAt - SPAN_MS && point.at <= sampledAt) },
    };
  }

  private async processes(before: ProcessReading | null, after: ProcessReading | null, cores: number): Promise<Pick<WebMachine, "processes" | "tomo">> {
    // Use is a difference: with either list missing there is none, and calling everything idle would be wrong.
    if (!before || !after || after.at <= before.at) return { processes: null, tomo: null };
    const elapsed = after.at - before.at;
    const earlier = new Map(before.list.map((sample) => [sample.pid, sample]));
    const { daemonPid, webPid } = this.options;
    const rows = after.list.filter((sample) => !(sample.ppid === webPid && OWN_TOOLS.has(sample.name))).map((sample) => {
      const old = earlier.get(sample.pid);
      // A pid the earlier list did not have, or one that has been reused, has done all its work since.
      const same = old && old.startedAt === sample.startedAt && old.cpuMs <= sample.cpuMs;
      return { sample, raw: ((sample.cpuMs - (same ? old.cpuMs : 0)) / (elapsed * cores)) * 100 };
    }).map(({ sample, raw }) => ({ sample, raw, percent: clampPercent(raw) }));
    const { kinds, agentOf } = classify(after.list, daemonPid, webPid);
    const agents = [...new Set(agentOf.values())].filter((pid) => pid !== webPid);
    const { sessions: lookUp } = this.options;
    const sessions = lookUp && await this.labels.run("sessions", () => lookUp(agents));
    const byCpu = [...rows].sort((a, b) => b.percent - a.percent || b.sample.rssBytes - a.sample.rssBytes);
    const byMemory = [...rows].sort((a, b) => b.sample.rssBytes - a.sample.rssBytes);
    const kept = new Set([...byCpu.slice(0, TOP_PROCESSES), ...byMemory.slice(0, TOP_PROCESSES)]);
    const tomo = { cpuPercent: 0, memoryBytes: 0, count: 0 };
    // Added up before rounding: many small shares would each round to nothing.
    for (const { sample, raw } of rows) if (kinds.has(sample.pid)) { tomo.cpuPercent += raw; tomo.memoryBytes += sample.rssBytes; tomo.count++; }
    return {
      tomo: tomo.count ? { ...tomo, cpuPercent: clampPercent(tomo.cpuPercent) } : null,
      processes: byCpu.filter((row) => kept.has(row)).map(({ sample, percent }) => ({
        pid: sample.pid, name: sample.name, cpuPercent: percent, memoryBytes: sample.rssBytes,
        kind: kinds.get(sample.pid) ?? null, session: sessions?.get(agentOf.get(sample.pid) ?? -1) ?? null,
      })),
    };
  }

  /** The system's volume and those of `paths`, each once, with everything it is used for. */
  private async volumes(): Promise<WebMachineVolume[]> {
    const { source, paths } = this.options;
    const wanted: Array<{ role: WebMachineVolumeRole; path: string }> = [{ role: "system", path: "/" }, ...paths];
    // One read per path, so two roles in one folder do not wait on each other.
    const reads = new Map([...new Set(wanted.map(({ path }) => path))].map((path) => [path, source.volume(path).catch(() => null)]));
    const found = new Map<string, WebMachineVolume>();
    for (const { role, path } of wanted) {
      const sample: VolumeSample | null = await reads.get(path)!;
      const key = sample ? `device:${sample.device}` : `path:${path}`;
      const volume = found.get(key) ?? { name: sample?.mountName || null, roles: [],
        totalBytes: sample?.totalBytes ?? null, usedBytes: sample?.usedBytes ?? null, freeBytes: sample?.freeBytes ?? null };
      if (!volume.roles.includes(role)) volume.roles.push(role);
      found.set(key, volume);
    }
    return [...found.values()];
  }
}
