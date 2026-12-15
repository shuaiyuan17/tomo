import { execFile } from "node:child_process";
import { readdir, readFile, realpath, stat, statfs } from "node:fs/promises";
import { cpus, loadavg, totalmem, uptime } from "node:os";
import { basename, dirname } from "node:path";
import { inheritedEnv } from "../child-env.js";
import { parseMeminfo, parsePageSize, parsePs, parseProcStat, parsePsi, parseSysctl, parseVmStat, type MemorySample, type Pressure, type ProcessSample, type SwapSample } from "./parse.js";

/**
 * Where the machine's figures come from. CPU, load and uptime are a system
 * call in this process; the rest is a small system tool on macOS (`ps`,
 * `vm_stat`, `sysctl`: a few ms each) and a read of /proc on Linux.
 * Everything asynchronous resolves to null when it cannot be had in time.
 */
export interface MachineSource {
  platform: "macos" | "linux" | "other";
  /** Time every core has spent working and idle since boot, added up. */
  cpuTimes(): { busy: number; total: number; cores: number } | null;
  load(): [number, number, number] | null;
  uptimeSeconds(): number | null;
  memory(): Promise<MemorySample | null>;
  /** Swap and memory pressure. */
  strain(): Promise<{ swap: SwapSample | null; pressure: Pressure | null }>;
  processes(): Promise<ProcessSample[] | null>;
  volume(path: string): Promise<VolumeSample | null>;
}
export interface VolumeSample { device: number; mountName: string; totalBytes: number; usedBytes: number; freeBytes: number }

/** How long any one reading may take: a stuck tool or a network disk that went away costs that one figure, not the page. */
export const READ_TIMEOUT_MS = 3_000;

/** stdout of a system tool; what it printed still counts when it exits non-zero (`sysctl` with one unknown name). */
function run(file: string, args: string[]): Promise<string | null> {
  return new Promise((resolve) => {
    try {
      // Numbers with a dot whatever the owner's locale; names may be any UTF-8.
      execFile(file, args, { timeout: READ_TIMEOUT_MS, killSignal: "SIGKILL", maxBuffer: 4 * 1024 * 1024, encoding: "utf8",
        env: { ...(inheritedEnv() ?? process.env), LC_ALL: "", LC_NUMERIC: "C", LC_CTYPE: "UTF-8" } },
      (error, stdout) => resolve(error && (error.killed || !stdout) ? null : stdout));
    } catch { resolve(null); }
  });
}

const read = (path: string) => readFile(path, "utf8").catch(() => null);

/**
 * `work`, or null after READ_TIMEOUT_MS. While an earlier call under the same
 * key has not come back (a file system call cannot be cancelled), further
 * ones are null at once, so a dead disk holds one thread, not all of them.
 */
export class Deadline {
  private readonly pending = new Set<string>();
  constructor(private readonly ms = READ_TIMEOUT_MS) {}
  run<T>(key: string, work: () => Promise<T | null>): Promise<T | null> {
    if (this.pending.has(key)) return Promise.resolve(null);
    this.pending.add(key);
    return new Promise((resolve) => {
      const timer = setTimeout(() => resolve(null), this.ms);
      const settle = (value: T | null) => { clearTimeout(timer); this.pending.delete(key); resolve(value); };
      work().then(settle, () => settle(null));
    });
  }
}

async function readVolume(given: string): Promise<VolumeSample> {
  const path = await realpath(given);
  const { dev } = await stat(path);
  const fs = await statfs(path);
  // The mount point: the topmost folder still on the same device.
  let mount = path;
  for (let parent = dirname(mount); parent !== mount; parent = dirname(mount)) {
    if ((await stat(parent)).dev !== dev) break;
    mount = parent;
  }
  return { device: dev, mountName: basename(mount), totalBytes: fs.blocks * fs.bsize, usedBytes: (fs.blocks - fs.bfree) * fs.bsize, freeBytes: fs.bavail * fs.bsize };
}

/** Files of /proc read at once: they are short, and hundreds at a time would only queue. */
const PROC_BATCH = 64;
async function readProc(root: string, pageSize: number): Promise<ProcessSample[] | null> {
  const pids = (await readdir(root)).filter((name) => /^\d+$/.test(name));
  const out: ProcessSample[] = [];
  for (let i = 0; i < pids.length; i += PROC_BATCH) {
    const texts = await Promise.all(pids.slice(i, i + PROC_BATCH).map((pid) => read(`${root}/${pid}/stat`)));
    // A process may end between the listing and the read.
    for (const text of texts) { const sample = text && parseProcStat(text, pageSize); if (sample) out.push(sample); }
  }
  return out.length ? out : null;
}

/** This machine's own figures. `proc`: the /proc to read (tests). */
export function systemSource(platform: NodeJS.Platform = process.platform, proc = "/proc"): MachineSource {
  const deadline = new Deadline();
  const mac = platform === "darwin", linux = platform === "linux";
  let pageSize: number | undefined;
  return {
    platform: mac ? "macos" : linux ? "linux" : "other",
    cpuTimes() {
      const cores = cpus();
      if (!cores.length) return null;
      let busy = 0, total = 0;
      for (const { times } of cores) {
        const working = times.user + times.nice + times.sys + times.irq;
        busy += working; total += working + times.idle;
      }
      return { busy, total, cores: cores.length };
    },
    // Windows has no load average; Node answers zeros there.
    load() { const [a, b, c] = loadavg(); return platform === "win32" ? null : [a!, b!, c!]; },
    uptimeSeconds() { try { return uptime(); } catch { return null; } },
    async memory() {
      if (mac) { const text = await run("/usr/bin/vm_stat", []); return text ? parseVmStat(text, totalmem()) : null; }
      if (linux) { const text = await read(`${proc}/meminfo`); return text ? parseMeminfo(text).memory : null; }
      return null;
    },
    async strain() {
      if (mac) return parseSysctl(await run("/usr/sbin/sysctl", ["vm.swapusage", "kern.memorystatus_vm_pressure_level"]) ?? "");
      if (linux) {
        const [meminfo, psi] = await Promise.all([read(`${proc}/meminfo`), read(`${proc}/pressure/memory`)]);
        return { swap: meminfo ? parseMeminfo(meminfo).swap : null, pressure: psi ? parsePsi(psi) : null };
      }
      return { swap: null, pressure: null };
    },
    async processes() {
      // `ucomm` is the executable's name as the kernel has it: no path, no arguments, nothing a process wrote over argv.
      if (mac) { const text = await run("/bin/ps", ["-axo", "pid=,ppid=,time=,rss=,ucomm="]); const list = parsePs(text ?? ""); return list.length ? list : null; }
      if (!linux) return null;
      return deadline.run("proc", async () => {
        pageSize ??= parsePageSize(await read(`${proc}/self/smaps`) ?? "");
        return readProc(proc, pageSize);
      });
    },
    volume: (path) => deadline.run(path, () => readVolume(path)),
  };
}
