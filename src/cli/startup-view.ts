/**
 * Reading the daemon's startup report (src/startup-report.ts) from the CLI:
 * wait for a start to settle, and say how it went in a few plain lines.
 * Used by `tomo start`, `tomo init` and `tomo status`.
 */
import { readStartupReport, type ChannelHealth, type StartupReport } from "../startup-report.js";
import { sleep } from "../sleep.js";

/** Shown under their own heading elsewhere (the web line in `tomo status`). */
const HIDDEN_CHANNELS = new Set(["web"]);

export type StartupWaitOutcome =
  | { kind: "settled"; report: StartupReport }
  | { kind: "exited"; code: number | null; report: StartupReport | null }
  | { kind: "timeout"; report: StartupReport | null };

/**
 * Resolve once the report for `pid` leaves `starting`, the process is gone
 * (`isAlive` false, or `exited` settles), or `timeoutMs` passes.
 */
export async function awaitStartupSettled(opts: {
  reportPath: string;
  pid: number;
  isAlive: () => boolean;
  exited?: Promise<number | null>;
  timeoutMs?: number;
  pollMs?: number;
}): Promise<StartupWaitOutcome> {
  const timeoutMs = opts.timeoutMs ?? 45_000;
  const pollMs = opts.pollMs ?? 250;
  const started = Date.now();
  let exitCode: number | null | undefined;
  void opts.exited?.then((code) => { exitCode = code; });
  const mine = (): StartupReport | null => {
    const r = readStartupReport(opts.reportPath);
    return r && r.pid === opts.pid ? r : null;
  };
  for (;;) {
    const report = mine();
    // Let a settled `exited` land, then check the process is still there: a
    // report that says "running" proves nothing about a process that has died since.
    await sleep(0);
    const gone = exitCode !== undefined || !opts.isAlive();
    if (gone) return { kind: "exited", code: exitCode ?? null, report: mine() ?? report };
    if (report && report.state !== "starting") {
      if (report.state === "running") return { kind: "settled", report };
      return { kind: "exited", code: exitCode ?? null, report };
    }
    if (Date.now() - started >= timeoutMs) return { kind: "timeout", report };
    await sleep(pollMs);
  }
}

/** One line per channel, plus the fix for each that is down. */
export function renderChannelHealth(channels: Record<string, ChannelHealth>, indent = "  "): string[] {
  const lines: string[] = [];
  for (const [name, health] of Object.entries(channels)) {
    if (HIDDEN_CHANNELS.has(name)) continue;
    if (health.state === "up") lines.push(`${indent}✓ ${name}`);
    else if (health.state === "starting") lines.push(`${indent}… ${name} — still starting`);
    else {
      lines.push(`${indent}✗ ${name} — ${health.problem.reason}`);
      if (health.problem.fix) lines.push(`${indent}    Fix: ${health.problem.fix}`);
    }
  }
  return lines;
}

/** Whether any channel a person can message (not the web UI) is up. */
function anyMessagingChannelUp(channels: Record<string, ChannelHealth>): boolean {
  return Object.entries(channels).some(([name, h]) => !HIDDEN_CHANNELS.has(name) && h.state === "up");
}

/** What `tomo start` prints once it knows how the start went. */
export function renderStartOutcome(outcome: StartupWaitOutcome, pid: number): { lines: string[]; ok: boolean } {
  const lines: string[] = [];
  if (outcome.kind === "exited") {
    const problem = outcome.report?.problem;
    lines.push(`Tomo could not start${problem ? `: ${problem.reason}` : "."}`);
    if (problem?.fix) lines.push(`  Fix: ${problem.fix}`);
    if (outcome.report) lines.push(...renderChannelHealth(outcome.report.channels));
    return { lines, ok: false };
  }
  const report = outcome.report;
  if (outcome.kind === "timeout") {
    lines.push(`Tomo is running (PID ${pid}) but has not finished starting yet.`);
    if (report) lines.push(...renderChannelHealth(report.channels));
    lines.push("Run `tomo status` in a minute to see how it went.");
    return { lines, ok: true };
  }
  const channels = outcome.report.channels;
  const downs = Object.entries(channels).flatMap(([name, h]) => (!HIDDEN_CHANNELS.has(name) && h.state === "down" ? [h] : []));
  const down = downs.length;
  // A channel down for anything but a setup problem is one that keeps trying by itself (the start fails otherwise).
  const toFix = downs.filter((h) => h.problem.setup === true).length;
  const what = toFix === down ? `off until you fix ${down === 1 ? "it" : "them"}` : toFix === 0 ? "not connected yet; Tomo keeps trying" : "down";
  if (down === 0) lines.push(`Tomo is running (PID ${pid}).`);
  else if (anyMessagingChannelUp(channels)) lines.push(`Tomo is running (PID ${pid}), but ${down === 1 ? "one channel is" : `${down} channels are`} ${what}:`);
  else lines.push(`Tomo is running (PID ${pid}), but no chat channel could start:`);
  lines.push(...renderChannelHealth(channels));
  lines.push(...renderMcpMissingEnv(outcome.report.mcpMissingEnv));
  return { lines, ok: true };
}

/** The daemon's unset MCP variables (`StartupReport.mcpMissingEnv`), as warning lines. */
export function renderMcpMissingEnv(missing: Record<string, string[]> | undefined): string[] {
  const entries = Object.entries(missing ?? {}).filter(([, vars]) => vars.length > 0);
  if (entries.length === 0) return [];
  return [
    "MCP servers refer to environment variables Tomo does not have (they were left empty):",
    ...entries.map(([server, vars]) => `  ! ${server}: ${vars.join(", ")}`),
    "  Fix: write the values into ~/.tomo/config.json (autostart does not see your shell's variables), then `tomo restart`.",
  ];
}

/**
 * For a daemon someone else launched (the LaunchAgent): wait for its pid file
 * to appear, then for its start to settle. `null` pid: nothing appeared.
 */
export async function awaitLaunchedDaemon(opts: {
  reportPath: string;
  readPid: () => number | null;
  isAlive: (pid: number) => boolean;
  /** When the launch was asked for: a report older than this is from an earlier run. */
  since: number;
  appearTimeoutMs?: number;
  settleTimeoutMs?: number;
  pollMs?: number;
}): Promise<{ pid: number | null; outcome: StartupWaitOutcome }> {
  const appearTimeoutMs = opts.appearTimeoutMs ?? 15_000;
  const pollMs = opts.pollMs ?? 250;
  const started = Date.now();
  for (;;) {
    const pid = opts.readPid();
    if (pid !== null) {
      const outcome = await awaitStartupSettled({
        reportPath: opts.reportPath, pid, isAlive: () => opts.isAlive(pid), timeoutMs: opts.settleTimeoutMs, pollMs,
      });
      return { pid, outcome };
    }
    // It may have started and died already (a setup failure takes a second):
    // the report says why, so don't wait out the timeout for it.
    const report = readStartupReport(opts.reportPath);
    const recent = report && report.startedAt >= opts.since - 1_000 ? report : null;
    // Early only for a report strictly after the request: one from just
    // before it is likely the failure the person is retrying after a fix.
    if (report && report.startedAt >= opts.since && (report.state === "failed" || report.state === "crashed")) {
      return { pid: null, outcome: { kind: "exited", code: null, report } };
    }
    if (Date.now() - started >= appearTimeoutMs) {
      return { pid: null, outcome: recent && recent.state !== "running" && recent.state !== "starting"
        ? { kind: "exited", code: null, report: recent }
        : { kind: "timeout", report: null } };
    }
    await sleep(pollMs);
  }
}
