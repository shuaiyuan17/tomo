import { execFile } from "node:child_process";
import { readFileSync, readdirSync } from "node:fs";
import { log } from "../../logger.js";
import { TOMO_SESSION_KEY_ENV } from "../../restart-reason.js";
import { sleep } from "../../sleep.js";
import { taskIdFromSessionKey } from "../../sessions/keys.js";

/**
 * Reaps what an ended sub-session left running on this machine: processes
 * its session started (a background script, a dev server, a `simctl
 * recordVideo`) and the simulators it booted.
 *
 * Processes are found by their environment, not their parentage. Every
 * session's SDK child is spawned with `TOMO_SESSION_KEY=task:<id>`
 * (sdk-options.ts), and everything it starts inherits it: a background
 * command keeps it after its shell exits and it is re-parented to launchd,
 * and after a daemon restart. The process group would not do: the SDK child
 * shares the daemon's group, and each Bash call makes a group of its own.
 *
 * Never touched: this process, its ancestors, and its direct children (the
 * live sessions' own CLIs and the web child: their lifecycle is the session
 * manager's). A process is a candidate only when the task its tag names has
 * ended (`isEnded`, asked again just before each signal), so the owner's
 * processes (no tag), a CI runner (no tag), the owner's DM session (`dm:`)
 * and a sub-session still working are never matched.
 *
 * Simulators carry no environment of ours: they are matched by name, by the
 * convention the sub-session prompt states ("Tomo s12 iPhone"), and shut
 * down (never deleted).
 */

export interface ProcEntry {
  pid: number;
  ppid: number;
  /** The process's own `TOMO_SESSION_KEY`, from its environment (not its arguments). */
  sessionKey?: string;
}

export interface SimulatorEntry {
  udid: string;
  name: string;
}

export interface ReaperIo {
  /** Every process on the machine visible to us, with its session tag. */
  listProcesses(): Promise<ProcEntry[]>;
  /** Send a signal; false when the process is gone (or not ours). */
  kill(pid: number, signal: NodeJS.Signals): boolean;
  /** Booted simulators (empty where there are none, or no simctl). */
  listBootedSimulators(): Promise<SimulatorEntry[]>;
  shutdownSimulator(udid: string): Promise<void>;
  sleep(ms: number): Promise<void>;
  selfPid: number;
}

export interface ReapResult {
  killed: Array<{ pid: number; task: string }>;
  simulators: Array<{ udid: string; name: string; task: string }>;
}

/** How long a SIGTERM'd process has before SIGKILL. */
export const REAP_GRACE_MS = 3_000;

/**
 * The task a simulator is named for: "Tomo s85 iPhone" → "s85". The word
 * "Tomo" before the id is part of the convention, so the owner's own
 * simulators ("iPhone 16s") never match.
 */
export function taskIdInSimulatorName(name: string): string | undefined {
  const m = /(?:^|[^A-Za-z0-9])tomo[ _-]+(s\d+)(?![A-Za-z0-9])/i.exec(name);
  return m ? m[1]!.toLowerCase() : undefined;
}

/** The processes to signal: tagged with an ended task, and not ours to keep. */
export function selectVictims(procs: readonly ProcEntry[], selfPid: number, isEnded: (taskId: string) => boolean): Array<{ pid: number; task: string }> {
  const byPid = new Map(procs.map((p) => [p.pid, p]));
  const keep = new Set<number>([selfPid, 0, 1]);
  // Our ancestors: a daemon started from a task's shell carries that task's tag.
  for (let cur = byPid.get(selfPid), hops = 0; cur && hops < 64; cur = byPid.get(cur.ppid), hops++) keep.add(cur.ppid);
  const out: Array<{ pid: number; task: string }> = [];
  for (const p of procs) {
    if (p.pid <= 1 || keep.has(p.pid) || p.ppid === selfPid || !p.sessionKey) continue;
    const task = taskIdFromSessionKey(p.sessionKey);
    if (task && isEnded(task)) out.push({ pid: p.pid, task });
  }
  return out;
}

export class TaskProcessReaper {
  private running: Promise<void> | null = null;
  private again: { isEnded: (taskId: string) => boolean; reason: string } | null = null;

  constructor(private readonly io: ReaperIo, private readonly graceMs = REAP_GRACE_MS) {}

  /**
   * Reap everything left by tasks that `isEnded` says are over. One pass at a
   * time: a call made while one runs is folded into one more pass after it
   * (with the newest predicate). Never throws.
   */
  request(isEnded: (taskId: string) => boolean, reason: string): Promise<void> {
    if (this.running) {
      this.again = { isEnded, reason };
      return this.running;
    }
    const run = async () => {
      let next: { isEnded: (taskId: string) => boolean; reason: string } | null = { isEnded, reason };
      while (next) {
        const cur: { isEnded: (taskId: string) => boolean; reason: string } = next;
        this.again = null;
        try {
          await this.reap(cur.isEnded, cur.reason);
        } catch (err) {
          log.warn({ err, reason: cur.reason }, "Reaping an ended sub-session's processes failed");
        }
        next = this.again;
      }
    };
    this.running = run().finally(() => { this.running = null; });
    return this.running;
  }

  /** One pass. */
  async reap(isEnded: (taskId: string) => boolean, reason: string): Promise<ReapResult> {
    const result: ReapResult = { killed: [], simulators: [] };
    const victims = selectVictims(await this.io.listProcesses(), this.io.selfPid, isEnded);
    if (victims.length > 0) {
      for (const v of victims) if (this.io.kill(v.pid, "SIGTERM")) result.killed.push(v);
      if (result.killed.length > 0) {
        await this.io.sleep(this.graceMs);
        // Asked again: a pid that is gone may have been reused, and a task
        // reopened meanwhile keeps what is left.
        const left = new Set(selectVictims(await this.io.listProcesses(), this.io.selfPid, isEnded).map((v) => v.pid));
        for (const v of result.killed) if (left.has(v.pid)) this.io.kill(v.pid, "SIGKILL");
      }
    }
    let sims: SimulatorEntry[] = [];
    try {
      sims = await this.io.listBootedSimulators();
    } catch (err) {
      log.debug({ err }, "Could not list booted simulators");
    }
    for (const sim of sims) {
      const task = taskIdInSimulatorName(sim.name);
      if (!task || !isEnded(task)) continue;
      try {
        await this.io.shutdownSimulator(sim.udid);
        result.simulators.push({ ...sim, task });
      } catch (err) {
        log.warn({ err, udid: sim.udid, name: sim.name }, "Could not shut down an ended sub-session's simulator");
      }
    }
    if (result.killed.length > 0 || result.simulators.length > 0) {
      log.info({ reason, killed: result.killed, simulators: result.simulators }, "Reaped what ended sub-sessions left running");
    }
    return result;
  }
}

// ---------------------------------------------------------------------------
// The real machine
// ---------------------------------------------------------------------------

function run(cmd: string, args: string[], timeoutMs = 30_000): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { encoding: "utf8", maxBuffer: 256 * 1024 * 1024, timeout: timeoutMs }, (err, stdout) => {
      if (err) reject(err);
      else resolve(stdout);
    });
  });
}

const TAG_RE = new RegExp(`(?:^|\\s)${TOMO_SESSION_KEY_ENV}=(\\S+)`, "g");

/**
 * macOS: `ps -E` appends the environment to the arguments, with nothing to
 * tell where one ends. So the arguments are listed alone too, and the tag is
 * read only from what follows them: an argument that happens to spell the
 * tag (a `grep` for it) is not an environment.
 */
export function parseDarwinPs(argsOut: string, envOut: string): ProcEntry[] {
  const line = /^\s*(\d+)\s+(\d+)\s(.*)$/;
  const args = new Map<number, string>();
  for (const l of argsOut.split("\n")) {
    const m = line.exec(l);
    if (m) args.set(Number(m[1]), m[3]!);
  }
  const out: ProcEntry[] = [];
  for (const l of envOut.split("\n")) {
    const m = line.exec(l);
    if (!m) continue;
    const pid = Number(m[1]);
    const entry: ProcEntry = { pid, ppid: Number(m[2]) };
    const full = m[3]!;
    const own = args.get(pid);
    if (own !== undefined && full.startsWith(own) && full.length > own.length) {
      let key: string | undefined;
      for (const t of full.slice(own.length).matchAll(TAG_RE)) key = t[1];
      if (key) entry.sessionKey = key;
    }
    out.push(entry);
  }
  return out;
}

async function listDarwin(): Promise<ProcEntry[]> {
  const argsOut = await run("/bin/ps", ["-axww", "-o", "pid=,ppid=,command="]);
  const envOut = await run("/bin/ps", ["-axwwE", "-o", "pid=,ppid=,command="]);
  return parseDarwinPs(argsOut, envOut);
}

function listLinux(): ProcEntry[] {
  const out: ProcEntry[] = [];
  for (const name of readdirSync("/proc")) {
    if (!/^\d+$/.test(name)) continue;
    try {
      const stat = readFileSync(`/proc/${name}/stat`, "utf8");
      const ppid = Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1]);
      const entry: ProcEntry = { pid: Number(name), ppid };
      try {
        const env = readFileSync(`/proc/${name}/environ`, "utf8").split("\0");
        const tag = env.find((e) => e.startsWith(`${TOMO_SESSION_KEY_ENV}=`));
        if (tag) entry.sessionKey = tag.slice(TOMO_SESSION_KEY_ENV.length + 1);
      } catch { /* not ours to read */ }
      out.push(entry);
    } catch { /* gone */ }
  }
  return out;
}

export const systemReaperIo: ReaperIo = {
  async listProcesses() {
    if (process.platform === "darwin") return listDarwin();
    if (process.platform === "linux") return listLinux();
    return [];
  },
  kill(pid, signal) {
    try {
      process.kill(pid, signal);
      return true;
    } catch {
      return false;
    }
  },
  async listBootedSimulators() {
    if (process.platform !== "darwin") return [];
    let text: string;
    try {
      text = await run("/usr/bin/xcrun", ["simctl", "list", "devices", "booted", "-j"]);
    } catch {
      return []; // no Xcode
    }
    const parsed = JSON.parse(text) as { devices?: Record<string, Array<{ udid?: unknown; name?: unknown; state?: unknown }>> };
    const out: SimulatorEntry[] = [];
    for (const list of Object.values(parsed.devices ?? {})) {
      for (const d of list) {
        if (typeof d.udid === "string" && typeof d.name === "string" && d.state === "Booted") out.push({ udid: d.udid, name: d.name });
      }
    }
    return out;
  },
  async shutdownSimulator(udid) {
    await run("/usr/bin/xcrun", ["simctl", "shutdown", udid], 120_000);
  },
  sleep,
  selfPid: process.pid,
};
