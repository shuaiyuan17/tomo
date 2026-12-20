/**
 * The daemon's account of its start for `tomo start`, `status` and `init`.
 * Written whole by the daemon only; readers treat unreadable as no report.
 */
import { mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { writeJsonAtomicSync } from "./fs-utils.js";
import type { StartupProblem } from "./startup-errors.js";

export type ChannelHealth =
  | { state: "starting" }
  | { state: "up"; since: number }
  | { state: "down"; since: number; problem: StartupProblem };

export interface StartupReport {
  pid: number;
  startedAt: number;
  updatedAt: number;
  /** `starting` until every channel has settled; `failed`/`crashed` are written on the way out. */
  state: "starting" | "running" | "failed" | "crashed" | "stopped";
  channels: Record<string, ChannelHealth>;
  /** Exited 0 on a setup problem, which KeepAlive does not restart: fix it and `tomo restart`. */
  waitingForFix?: true;
  /** Starts in a row on this setup problem; launchd gives up only after a few, so a passing one is retried. */
  setupStreak?: { key: string; count: number };
  /** Why the process ended, for `failed` and `crashed`. */
  problem?: StartupProblem;
  /** Env vars an MCP config names that were unset in the daemon (under launchd, not a terminal's environment). */
  mcpMissingEnv?: Record<string, string[]>;
  /** How the run before this one ended, when it did not stop cleanly. */
  previousExit?: UncleanExit;
}

/** `vanished`: killed before it could write (still `starting` or `running`). `at`: its last write. */
export interface UncleanExit {
  state: "failed" | "crashed" | "vanished";
  pid: number;
  at: number;
  problem?: StartupProblem;
}

/** Once its process is gone; null when it stopped cleanly or wrote nothing. */
export function uncleanExit(report: StartupReport | null): UncleanExit | null {
  if (!report || report.state === "stopped") return null;
  const state = report.state === "failed" || report.state === "crashed" ? report.state : "vanished";
  return { state, pid: report.pid, at: report.updatedAt, ...(report.problem ? { problem: report.problem } : {}) };
}

/** Only a report that says so: no report, or one that could not be read, is not a clean stop. */
export function stoppedCleanly(report: StartupReport | null): boolean {
  return report?.state === "stopped";
}

/** Crashed or killed, not failed to start; once per streak, so a crash loop does not message every half minute. */
export function uncleanExitToTell(previous: StartupReport | null): UncleanExit | null {
  const exit = uncleanExit(previous);
  if (!exit || exit.state === "failed") return null;
  const before = previous?.previousExit;
  return before && before.state !== "failed" ? null : exit;
}

export function startupReportPath(tomoHome: string): string {
  return join(tomoHome, "data", "startup.json");
}

/** Never throws: a report that cannot be written only costs the CLI its explanation. */
function writeStartupReport(path: string, report: StartupReport): boolean {
  try {
    mkdirSync(dirname(path), { recursive: true });
    writeJsonAtomicSync(path, report, { mode: 0o600 });
    return true;
  } catch {
    return false;
  }
}

export function readStartupReport(path: string): StartupReport | null {
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as Partial<StartupReport> | null;
    if (!parsed || typeof parsed.pid !== "number" || typeof parsed.state !== "string"
      || !parsed.channels || typeof parsed.channels !== "object") return null;
    // Read by status and doctor, and by the next start to tell the owner: a shape another version wrote is left out.
    if (parsed.previousExit !== undefined && !isUncleanExit(parsed.previousExit)) delete parsed.previousExit;
    return parsed as StartupReport;
  } catch {
    return null;
  }
}

function isUncleanExit(value: unknown): value is UncleanExit {
  const exit = value as Partial<UncleanExit> | null;
  return typeof exit === "object" && exit !== null
    && (exit.state === "failed" || exit.state === "crashed" || exit.state === "vanished")
    && typeof exit.pid === "number" && typeof exit.at === "number"
    && (exit.problem === undefined || (typeof exit.problem === "object" && exit.problem !== null && typeof exit.problem.reason === "string"));
}

/** What identifies "the same setup problem" across starts: the reason and each down channel's reason. */
export function setupProblemKey(problem: StartupProblem, channels: Record<string, ChannelHealth>): string {
  const down = Object.entries(channels)
    .flatMap(([name, h]) => (h.state === "down" ? [`${name}: ${h.problem.reason}`] : []))
    .sort();
  return [problem.reason, ...down].join(" | ");
}

/** Holds the current report in memory and writes every change through. */
export class StartupReporter {
  private report: StartupReport;

  constructor(
    private readonly path: string,
    pid = process.pid,
    private readonly now: () => number = Date.now,
    previousExit: UncleanExit | null = null,
  ) {
    const t = now();
    this.report = { pid, startedAt: t, updatedAt: t, state: "starting", channels: {}, ...(previousExit ? { previousExit } : {}) };
  }

  current(): StartupReport { return this.report; }

  channel(name: string, health: ChannelHealth): void {
    this.update({ channels: { ...this.report.channels, [name]: health } });
  }

  running(): void { this.update({ state: "running" }); }

  /** Record `StartupReport.mcpMissingEnv`; nothing when there are none. */
  mcpMissingEnv(missing: Readonly<Record<string, readonly string[]>>): void {
    const entries = Object.entries(missing).filter(([, vars]) => vars.length > 0);
    if (entries.length === 0) return;
    this.update({ mcpMissingEnv: Object.fromEntries(entries.map(([server, vars]) => [server, [...vars]])) });
  }
  stopped(): void { this.update({ state: "stopped" }); }

  /** The process is about to exit because of `problem`. Synchronous, for the crash path. */
  ended(
    state: "failed" | "crashed",
    problem: StartupProblem,
    opts: { waitingForFix?: boolean; setupStreak?: { key: string; count: number } } = {},
  ): boolean {
    // The first cause wins: a crash after a clean stop is the stop's tail, and
    // a failed start goes on to exit through the crash path too.
    if (this.report.state !== "starting" && this.report.state !== "running") return false;
    return this.update({
      state, problem,
      ...(opts.waitingForFix ? { waitingForFix: true as const } : {}),
      ...(opts.setupStreak ? { setupStreak: opts.setupStreak } : {}),
    });
  }

  /** False when the file could not be written. */
  write(): boolean { return writeStartupReport(this.path, this.report); }

  private update(change: Partial<StartupReport>): boolean {
    this.report = { ...this.report, ...change, updatedAt: this.now() };
    return this.write();
  }
}
