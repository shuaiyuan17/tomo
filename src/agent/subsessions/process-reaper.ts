import { execFile } from "node:child_process";
import { readFile, readdir } from "node:fs/promises";
import { log } from "../../logger.js";
import { TOMO_DAEMON_PID_ENV, TOMO_SESSION_KEY_ENV } from "../../restart-reason.js";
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
 * manager's). A process is a candidate only when its environment carries all
 * three of a session's tags (`TOMO_SESSION_KEY`, `TOMO_DAEMON_PID`, and
 * `TOMO_SESSION_HOME` naming this daemon's home: another installation's
 * `task:s5` is not ours) and the task its key names has ended. So the
 * owner's processes (no tag), a CI runner (no tag), the owner's DM session
 * (`dm:`) and a sub-session still working are never matched. Each victim is
 * looked at again, by pid, right before each signal: same start time (a
 * reused pid is someone else), still tagged, task still ended.
 *
 * Simulators carry no environment of ours: they are matched by name, by the
 * convention the sub-session prompt states ("Tomo s12 iPhone"), and shut
 * down (never deleted).
 */

/** Env var naming the Tomo home of the daemon that spawned a session (sdk-options.ts): another installation's `s5` is not ours. */
export const TOMO_SESSION_HOME_ENV = "TOMO_SESSION_HOME";

export interface ProcEntry {
  pid: number;
  ppid: number;
  /** When it started, as `ps` says it (a pid reused by a new process has another). */
  started?: string;
  /** The process's own `TOMO_SESSION_KEY`, from its environment (not its arguments). */
  sessionKey?: string;
  /** Its `TOMO_SESSION_HOME`. */
  home?: string;
  /** Whether its environment also carries `TOMO_DAEMON_PID` (every session's does). */
  daemonPid?: boolean;
}

/** What a task's end lets go of: its processes, or a simulator named for it (stricter: only a task the table knows). */
export type ReapTarget = "process" | "simulator";
export type IsEnded = (taskId: string, what: ReapTarget) => boolean;

export interface SimulatorEntry {
  udid: string;
  name: string;
}

export interface ReaperIo {
  /** Processes on the machine visible to us, with their session tags; `pids`: only those. */
  listProcesses(pids?: readonly number[]): Promise<ProcEntry[]>;
  /** Send a signal; false when the process is gone (or not ours). */
  kill(pid: number, signal: NodeJS.Signals): boolean;
  /** Booted simulators (empty where there are none, or no simctl). */
  listBootedSimulators(): Promise<SimulatorEntry[]>;
  shutdownSimulator(udid: string): Promise<void>;
  sleep(ms: number): Promise<void>;
  selfPid: number;
  /** This daemon's Tomo home: only processes whose TOMO_SESSION_HOME is this one are ours. */
  home: string;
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

/** The processes to signal: tagged with an ended task of this home, and not ours to keep. */
export function selectVictims(procs: readonly ProcEntry[], selfPid: number, home: string, isEnded: IsEnded): Array<{ pid: number; task: string; started?: string }> {
  const byPid = new Map(procs.map((p) => [p.pid, p]));
  const keep = new Set<number>([selfPid, 0, 1]);
  // Our ancestors: a daemon started from a task's shell carries that task's tag.
  for (let cur = byPid.get(selfPid), hops = 0; cur && hops < 64; cur = byPid.get(cur.ppid), hops++) keep.add(cur.ppid);
  // Asked once per task per pass (a pass sees many processes of one task).
  const ended = new Map<string, boolean>();
  const out: Array<{ pid: number; task: string; started?: string }> = [];
  for (const p of procs) {
    if (p.pid <= 1 || keep.has(p.pid) || p.ppid === selfPid || !p.sessionKey || !p.daemonPid || p.home !== home) continue;
    const task = taskIdFromSessionKey(p.sessionKey);
    if (!task) continue;
    if (!ended.has(task)) ended.set(task, isEnded(task, "process"));
    if (ended.get(task)) out.push({ pid: p.pid, task, ...(p.started !== undefined ? { started: p.started } : {}) });
  }
  return out;
}

/** The victims a fresh look still confirms: same pid, same start time, still tagged, still ended. */
function stillVictims(victims: ReadonlyArray<{ pid: number; task: string; started?: string }>, fresh: Array<{ pid: number; task: string; started?: string }>) {
  const now = new Map(fresh.map((v) => [v.pid, v]));
  return victims.filter((v) => {
    const f = now.get(v.pid);
    return f !== undefined && f.task === v.task && f.started === v.started;
  });
}

export class TaskProcessReaper {
  private running: Promise<void> | null = null;
  private again: { isEnded: IsEnded; reason: string } | null = null;

  constructor(private readonly io: ReaperIo, private readonly graceMs = REAP_GRACE_MS) {}

  /**
   * Reap everything left by tasks that `isEnded` says are over. One pass at a
   * time: a call made while one runs is folded into one more pass after it
   * (with the newest predicate). Never throws.
   */
  request(isEnded: IsEnded, reason: string): Promise<void> {
    if (this.running) {
      this.again = { isEnded, reason };
      return this.running;
    }
    const run = async () => {
      let next: { isEnded: IsEnded; reason: string } | null = { isEnded, reason };
      while (next) {
        const cur: { isEnded: IsEnded; reason: string } = next;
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
  async reap(isEnded: IsEnded, reason: string): Promise<ReapResult> {
    const result: ReapResult = { killed: [], simulators: [] };
    const io = this.io;
    const look = async (pids?: readonly number[]) => selectVictims(await io.listProcesses(pids), io.selfPid, io.home, isEnded);
    const victims = await look();
    if (victims.length > 0) {
      // Looked at again, just these, right before each signal: a pid whose
      // process ended since may belong to someone else now (another start
      // time), and a task reopened meanwhile keeps what it has.
      const confirmed = stillVictims(victims, await look(victims.map((v) => v.pid)));
      for (const v of confirmed) if (io.kill(v.pid, "SIGTERM")) result.killed.push({ pid: v.pid, task: v.task });
      if (result.killed.length > 0) {
        await io.sleep(this.graceMs);
        const termed = confirmed.filter((v) => result.killed.some((k) => k.pid === v.pid));
        for (const v of stillVictims(termed, await look(termed.map((t) => t.pid)))) io.kill(v.pid, "SIGKILL");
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
      if (!task || !isEnded(task, "simulator")) continue;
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

function run(cmd: string, args: string[], timeoutMs = 30_000, keepOutputOnFailure = false): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { encoding: "utf8", maxBuffer: 256 * 1024 * 1024, timeout: timeoutMs, env: { ...process.env, LC_ALL: "C" } }, (err, stdout) => {
      if (err && !(keepOutputOnFailure && typeof (err as { code?: unknown }).code === "number")) reject(err);
      else resolve(stdout);
    });
  });
}

/** The last `NAME=value` token in `env` (a later assignment of the same name wins, as in the environment). */
function lastToken(env: string, name: string): string | undefined {
  let value: string | undefined;
  for (const m of env.matchAll(new RegExp(`(?:^|\\s)${name}=(\\S+)`, "g"))) value = m[1];
  return value;
}

function tagEntry(entry: ProcEntry, env: string): void {
  const key = lastToken(env, TOMO_SESSION_KEY_ENV);
  if (key) entry.sessionKey = key;
  const home = lastToken(env, TOMO_SESSION_HOME_ENV);
  if (home) entry.home = home;
  if (lastToken(env, TOMO_DAEMON_PID_ENV)) entry.daemonPid = true;
}

const PS_LINE = /^\s*(\d+)\s+(\d+)\s+(\w{3} \w{3} [ \d]\d \d\d:\d\d:\d\d \d{4}) (.*)$/;

function psRows(out: string): Map<number, { ppid: number; started: string; command: string }> {
  const rows = new Map<number, { ppid: number; started: string; command: string }>();
  for (const l of out.split("\n")) {
    const m = PS_LINE.exec(l);
    if (m) rows.set(Number(m[1]), { ppid: Number(m[2]), started: m[3]!, command: m[4]! });
  }
  return rows;
}

/**
 * macOS: `ps -E` appends the environment to the arguments, with nothing to
 * tell where one ends. So the arguments are listed alone before and after,
 * and the tag is read only from what follows them, for a process whose
 * arguments did not change in between: an argument that happens to spell
 * the tag (a `grep` for it) is not an environment.
 */
export function parseDarwinPs(argsBefore: string, envOut: string, argsAfter: string = argsBefore): ProcEntry[] {
  const before = psRows(argsBefore);
  const after = psRows(argsAfter);
  const out: ProcEntry[] = [];
  for (const [pid, row] of psRows(envOut)) {
    const entry: ProcEntry = { pid, ppid: row.ppid, started: row.started };
    const b = before.get(pid);
    const a = after.get(pid);
    if (b && a && b.command === a.command && b.started === row.started && a.started === row.started
      && row.command.startsWith(b.command) && row.command.length > b.command.length) {
      tagEntry(entry, row.command.slice(b.command.length));
    }
    out.push(entry);
  }
  return out;
}

async function listDarwin(pids?: readonly number[]): Promise<ProcEntry[]> {
  if (pids && pids.length === 0) return [];
  const which = pids ? ["-p", pids.join(",")] : ["-ax"];
  const fmt = ["-o", "pid=,ppid=,lstart=,command="];
  // ps exits 1 when a listed pid is gone: what it printed still counts.
  const argsBefore = await run("/bin/ps", ["-ww", ...which, ...fmt], 30_000, true);
  const envOut = await run("/bin/ps", ["-wwE", ...which, ...fmt], 30_000, true);
  const argsAfter = await run("/bin/ps", ["-ww", ...which, ...fmt], 30_000, true);
  return parseDarwinPs(argsBefore, envOut, argsAfter);
}

async function listLinux(pids?: readonly number[]): Promise<ProcEntry[]> {
  const names = pids ? pids.map(String) : (await readdir("/proc")).filter((n) => /^\d+$/.test(n));
  const out: ProcEntry[] = [];
  for (const name of names) {
    try {
      const stat = await readFile(`/proc/${name}/stat`, "utf8");
      const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
      const entry: ProcEntry = { pid: Number(name), ppid: Number(fields[1]), started: fields[19] };
      try {
        tagEntry(entry, (await readFile(`/proc/${name}/environ`, "utf8")).split("\0").join(" "));
      } catch { /* not ours to read */ }
      out.push(entry);
    } catch { /* gone */ }
  }
  return out;
}

export const systemReaperIo: ReaperIo = {
  async listProcesses(pids) {
    if (process.platform === "darwin") return listDarwin(pids);
    if (process.platform === "linux") return listLinux(pids);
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
  home: "",
};

/** The machine, for the daemon whose Tomo home is `home`. */
export function systemReaperIoFor(home: string): ReaperIo {
  return { ...systemReaperIo, home };
}
