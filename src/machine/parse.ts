/** Readers of what the system tools and /proc print (src/machine/source.ts). Pure; anything unexpected is null or skipped, never a guess. */

export interface ProcessSample {
  pid: number; ppid: number; name: string;
  /** CPU time used since it started. */
  cpuMs: number;
  rssBytes: number;
  /** Set where the system says it (Linux): tells a reused pid from the process that had it. */
  startedAt?: string;
}
export interface MemorySample { totalBytes: number; usedBytes: number }
export interface SwapSample { totalBytes: number; usedBytes: number }
export type Pressure = "normal" | "warning" | "critical";

const MAX_NAME = 64;
/**
 * A process may name itself anything (Linux), so what reads as a path keeps
 * only its last part, and anything from what reads as an option or an
 * assignment on is dropped. One clean, bounded line; "?" when nothing is left.
 */
export function cleanName(raw: string): string {
  const text = raw.replace(/[\p{Cc}\p{Cf}]+/gu, " ").replace(/(?:^|\s)-{1,2}\w.*$|\S*=.*$/su, "").trim();
  // The kernel's own threads have a slash that is no path: "kworker/0:1", "ksoftirqd/3".
  const name = /^(?:kworker|ksoftirqd|migration|cpuhp|idle_inject|irq|jbd2)\/[\w:+-]+$/.test(text) ? text : text.slice(text.lastIndexOf("/") + 1).trim();
  return [...name].slice(0, MAX_NAME).join("") || "?";
}

/** `ps`'s TIME: `[dd-][hh:]mm:ss[.cc]`, in ms. */
export function parseCpuTime(text: string): number | null {
  const match = /^(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+(?:\.\d+)?)$/.exec(text);
  if (!match) return null;
  const [, days, hours, minutes, seconds] = match;
  return Math.round(((Number(days ?? 0) * 24 + Number(hours ?? 0)) * 60 + Number(minutes)) * 60_000 + Number(seconds) * 1000);
}

/** `ps -axo pid=,ppid=,time=,rss=,ucomm=` (macOS). */
export function parsePs(stdout: string): ProcessSample[] {
  const out: ProcessSample[] = [];
  for (const line of stdout.split("\n")) {
    const match = /^\s*(\d+)\s+(\d+)\s+(\S+)\s+(\d+)\s+(.*\S)\s*$/.exec(line);
    if (!match) continue;
    const cpuMs = parseCpuTime(match[3]!);
    if (cpuMs === null) continue;
    out.push({ pid: Number(match[1]), ppid: Number(match[2]), cpuMs, rssBytes: Number(match[4]) * 1024, name: cleanName(match[5]!) });
  }
  return out;
}

/** Linux counts process time in USER_HZ, which is 100 on every architecture Node runs on. */
const USER_HZ = 100;
/** `/proc/<pid>/stat`. The name sits in parentheses and may hold spaces and parentheses itself. */
export function parseProcStat(text: string, pageSize: number): ProcessSample | null {
  const open = text.indexOf("("), close = text.lastIndexOf(")");
  if (open < 0 || close < open) return null;
  const pid = Number.parseInt(text, 10);
  // After the name: state(3) ppid(4) … utime(14) stime(15) … starttime(22) vsize(23) rss(24).
  const rest = text.slice(close + 1).trim().split(/\s+/);
  const [ppid, utime, stime, rss] = [rest[1], rest[11], rest[12], rest[21]].map(Number);
  if (![pid, ppid, utime, stime, rss].every((value) => Number.isFinite(value))) return null;
  return { pid, ppid: ppid!, name: cleanName(text.slice(open + 1, close)), cpuMs: ((utime! + stime!) * 1000) / USER_HZ,
    rssBytes: Math.max(0, rss!) * pageSize, startedAt: rest[19] };
}

/** Time the cores spent working and in all since boot, in one unit of any size. */
export interface CpuTimes { busy: number; total: number; cores: number }
/**
 * `/proc/stat`. Not `os.cpus()`, which leaves out the time spent waiting for
 * a disk: its total would be short, and a machine copying files look busy.
 * Guest time is already within user and nice.
 */
export function parseStat(text: string): CpuTimes | null {
  const all = /^cpu +(.+)$/m.exec(text)?.[1]?.split(/\s+/).map(Number);
  const cores = text.match(/^cpu\d+ /gm)?.length ?? 0;
  if (!all || !cores || all.length < 4 || all.some((value) => !Number.isFinite(value))) return null;
  const [user, nice, system, idle, iowait = 0, irq = 0, softirq = 0, steal = 0] = all;
  const busy = user! + nice! + system! + irq + softirq + steal;
  return { busy, total: busy + idle! + iowait, cores };
}

/**
 * The btrfs file system holding `path`, from `/proc/self/mountinfo`, or null
 * on another kind. Each btrfs subvolume has a device number of its own, so
 * `/` and `/home` on one disk would otherwise read as two.
 */
export function btrfsSource(mountinfo: string, path: string): string | null {
  let best: { mount: string; type: string; source: string } | undefined;
  for (const line of mountinfo.split("\n")) {
    const [before, after] = line.split(" - ");
    const mount = before?.split(" ")[4]?.replace(/\\([0-7]{3})/g, (_, code: string) => String.fromCharCode(Number.parseInt(code, 8)));
    const [type, source] = after?.split(" ") ?? [];
    if (!mount || !type || !source || !(path === mount || path.startsWith(mount === "/" ? "/" : `${mount}/`))) continue;
    // A later mount over the same folder is the one in force.
    if (!best || mount.length >= best.mount.length) best = { mount, type, source };
  }
  return best?.type === "btrfs" ? best.source : null;
}

/** The page size, from the first mapping in `/proc/self/smaps` (4 KB when it does not say). */
export function parsePageSize(smaps: string): number {
  const match = /^KernelPageSize:\s+(\d+) kB$/m.exec(smaps);
  return match ? Number(match[1]) * 1024 : 4096;
}

/**
 * `vm_stat` (macOS): memory in use as Activity Monitor counts it, that is app
 * memory (anonymous pages less the purgeable ones), wired and compressed.
 */
export function parseVmStat(stdout: string, totalBytes: number): MemorySample | null {
  const page = Number(/page size of (\d+) bytes/.exec(stdout)?.[1]);
  const pages = (label: string) => Number(new RegExp(`^${label}:\\s+(\\d+)\\.?\\s*$`, "m").exec(stdout)?.[1] ?? Number.NaN);
  const used = (pages("Anonymous pages") - pages("Pages purgeable") + pages("Pages wired down") + pages("Pages occupied by compressor")) * page;
  return Number.isFinite(used) && totalBytes > 0 ? { totalBytes, usedBytes: Math.min(Math.max(0, used), totalBytes) } : null;
}

const UNITS: Record<string, number> = { K: 1024, M: 1024 ** 2, G: 1024 ** 3, T: 1024 ** 4 };
/** `sysctl vm.swapusage kern.memorystatus_vm_pressure_level` (macOS). */
export function parseSysctl(stdout: string): { swap: SwapSample | null; pressure: Pressure | null } {
  const size = (label: string) => {
    const match = new RegExp(`^vm\\.swapusage:.*\\b${label} = ([\\d.]+)([KMGT])`, "m").exec(stdout);
    return match ? Math.round(Number(match[1]) * UNITS[match[2]!]!) : Number.NaN;
  };
  const totalBytes = size("total"), usedBytes = size("used");
  const level = /^kern\.memorystatus_vm_pressure_level: (\d+)$/m.exec(stdout)?.[1];
  return {
    swap: Number.isFinite(totalBytes) && Number.isFinite(usedBytes) ? { totalBytes, usedBytes } : null,
    pressure: level === "1" ? "normal" : level === "2" ? "warning" : level === "4" ? "critical" : null,
  };
}

/** `/proc/meminfo`: in use is all but `MemAvailable`, what the kernel says it could still hand out. */
export function parseMeminfo(text: string): { memory: MemorySample | null; swap: SwapSample | null } {
  const kb = (label: string) => Number(new RegExp(`^${label}:\\s+(\\d+) kB$`, "m").exec(text)?.[1] ?? Number.NaN) * 1024;
  const pair = (total: number, free: number) => Number.isFinite(total) && Number.isFinite(free) ? { totalBytes: total, usedBytes: Math.max(0, total - free) } : null;
  return { memory: pair(kb("MemTotal"), kb("MemAvailable")), swap: pair(kb("SwapTotal"), kb("SwapFree")) };
}

/** Share of the last 10 s in which some (warning) or all (critical) work waited for memory, in percent. */
export const PSI_STALL_PERCENT = 10;
/** `/proc/pressure/memory`. Linux has no pressure level of its own, so these lines are ours. */
export function parsePsi(text: string): Pressure | null {
  const avg = (kind: "some" | "full") => Number(new RegExp(`^${kind} avg10=([\\d.]+)`, "m").exec(text)?.[1] ?? Number.NaN);
  const some = avg("some"), full = avg("full");
  if (!Number.isFinite(some)) return null;
  return full >= PSI_STALL_PERCENT ? "critical" : some >= PSI_STALL_PERCENT ? "warning" : "normal";
}
