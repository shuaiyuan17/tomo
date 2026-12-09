import { Command } from "commander";
import { existsSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { RESTART_REASON_FILE } from "../config.js";
import { TOMO_DAEMON_PID_ENV, TOMO_SESSION_KEY_ENV, resolveRestartInitiator, writeRestartReasonFile } from "../restart-reason.js";
import { createRestartRequest, formatRestartRequestResult } from "../restart-request.js";
import { spawn } from "node:child_process";
import { isAutostartEnabled, restartAutostart, startAutostartJob, stopLaunchdJob } from "./service.js";
import { defaultRuntimePaths } from "../runtime-paths.js";
import {
  isPidAlive,
  isRecordedProcessLive,
  getRunningPidRecord,
  waitForExit,
  DAEMON_STOP_TIMEOUT_MS,
} from "./status-info.js";
import type { PidFileRecord } from "./pidfile.js";

const TOMO_HOME = defaultRuntimePaths.tomoHome;
const LOG_FILE = join(defaultRuntimePaths.logsDir, "tomo.log");
/**
 * The session key to defer this restart to, or null to restart synchronously.
 *
 * Two conditions, not one. `TOMO_SESSION_KEY` alone says only that this
 * process descends from SOME session's shell at SOME point — env vars are
 * inherited by every child and survive the daemon that set them, so a restart
 * typed into a terminal that once had a session's environment, or run from a
 * script that captured it, would defer: write a request file, print "restart
 * scheduled", and be watched by nobody. Requiring `TOMO_DAEMON_PID` to name
 * the daemon that is running RIGHT NOW makes the claim self-validating —
 * a stale environment names a dead or different PID and falls through to the
 * synchronous path, which is the correct behaviour when there is no live
 * daemon to observe the handshake.
 *
 * A session spawned by a daemon predating `TOMO_DAEMON_PID` has no marker and
 * so restarts synchronously — the pre-existing behaviour, self-healing after
 * one restart. Returning the key rather than a boolean keeps the caller from
 * having to re-derive (and re-null-check) something already proven here.
 */
export function deferredRestartSessionKey(
  env: NodeJS.ProcessEnv = process.env,
  runningPid: number | null = getRunningPidRecord()?.pid ?? null,
): { sessionKey: string; daemonPid: number } | null {
  const sessionKey = env[TOMO_SESSION_KEY_ENV]?.trim();
  if (!sessionKey) return null;

  const stampedPid = Number(env[TOMO_DAEMON_PID_ENV]?.trim());
  if (!Number.isInteger(stampedPid) || stampedPid <= 0) return null;
  if (runningPid === null || stampedPid !== runningPid) return null;

  return { sessionKey, daemonPid: stampedPid };
}

export interface StopDeps {
  autostartEnabled: () => boolean;
  stopLaunchd: () => Promise<void>;
  /** The live pid-file record, or null. Reaps a stale file as a side effect. */
  runningRecord: () => PidFileRecord | null;
  alive: (pid: number) => boolean;
  /** Full identity check — is the RECORDED process still the one on that pid? */
  recordLive: (record: PidFileRecord) => boolean;
  kill: (pid: number, signal: NodeJS.Signals) => void;
  wait: (pid: number, timeoutMs: number) => Promise<boolean>;
  timeoutMs: number;
}

export interface StopOutcome {
  /** Process exit code the CLI should use. Non-zero means nothing was stopped. */
  code: number;
  message: string;
}

/**
 * `tomo stop`, as a pure-ish function so it can be tested without a process
 * exit. Every dependency is REQUIRED: an earlier draft took
 * `Partial<StopDeps>` and spread it over real defaults, so one forgotten key
 * in a future test would have quietly booted out the developer's actual
 * LaunchAgent. Tests must state the whole world they are running in.
 *
 * Two things this must not do, both of which it used to:
 *
 * 1. Report success on the strength of the launchd bootout alone.
 *    `isAutostartEnabled()` only checks that the plist FILE exists, and
 *    `stopLaunchdJob()` passes `ignoreFailure: true` so "no such job" is
 *    swallowed. With the plist on disk but the running daemon started by hand,
 *    the old code booted out a job that was not loaded, printed "Stopped
 *    Tomo", and left the manual daemon polling Telegram and holding the `imsg
 *    rpc` child — after which `tomo start` said "already running" with no
 *    explanation. So: always fall through to the pid file, exactly as
 *    `restartAutostart()` already does.
 *
 * 2. Report success on the strength of having SENT SIGTERM. The signal is
 *    asynchronous and the daemon's handler runs `agent.stop()` first, so the
 *    old `kill(); console.log("Stopped Tomo")` was true only by coincidence —
 *    and false outright when the handler was wedged. Wait for the pid to go
 *    away, and say so honestly when it does not.
 */
export async function performStopWith(deps: StopDeps): Promise<StopOutcome> {
  const autostart = deps.autostartEnabled();
  // Read the pid BEFORE the bootout: launchd may reap the process, and a pid
  // read afterwards would be null and indistinguishable from "not running".
  const record = deps.runningRecord();

  if (autostart) {
    try {
      await deps.stopLaunchd();
    } catch (err) {
      return { code: 1, message: `Failed to stop LaunchAgent: ${(err as Error).message}` };
    }
  }

  const autostartNote = autostart
    ? " (will restart at next login — use `tomo config` to disable autostart)"
    : "";

  if (record === null) {
    return { code: 0, message: `Tomo is not running.${autostart ? " (LaunchAgent unloaded; it will restart at next login.)" : ""}` };
  }
  const pid = record.pid;

  // The bootout above may already have taken it down — and, since that was
  // an await, the pid may by now belong to someone else. Confirm the recorded
  // identity immediately before signalling, not just before the bootout:
  // SIGTERMing a stranger who inherited a recycled pid is worse than doing
  // nothing. Either way, wait for the pid to actually disappear.
  const stopped = { code: 0, message: `Stopped Tomo (PID ${pid})${autostartNote}.` };
  if (deps.alive(pid)) {
    // Identity changed under us: the daemon is gone and the pid is someone
    // else's. Nothing to signal, and nothing to wait 60s for either.
    if (!deps.recordLive(record)) return stopped;
    try {
      deps.kill(pid, "SIGTERM");
    } catch {
      /* raced away between the liveness check and the signal — the wait below settles it */
    }
  }

  if (await deps.wait(pid, deps.timeoutMs)) return stopped;

  // The pid is alive, but is it still OUR daemon? The poll is deliberately
  // cheap (`kill(pid, 0)`), so a daemon that exited and had its pid recycled
  // by an unrelated process looks identical to one that is wedged. Confirm
  // once, here, rather than 600 times during the poll.
  if (!deps.recordLive(record)) return stopped;

  return {
    code: 1,
    message:
      `Tomo (PID ${pid}) is still running ${Math.round(deps.timeoutMs / 1000)}s after SIGTERM. `
      + `It may be finishing an in-flight turn — check \`tomo logs -f\`. `
      + `To force it: kill -9 ${pid}`,
  };
}

/** Real-world wiring for {@link performStopWith}. */
export function performStop(): Promise<StopOutcome> {
  return performStopWith({
    autostartEnabled: isAutostartEnabled,
    stopLaunchd: stopLaunchdJob,
    runningRecord: () => getRunningPidRecord(),
    alive: isPidAlive,
    recordLive: isRecordedProcessLive,
    kill: (pid, signal) => { process.kill(pid, signal); },
    wait: (pid, timeoutMs) => waitForExit(pid, timeoutMs),
    timeoutMs: DAEMON_STOP_TIMEOUT_MS,
  });
}

export const stopCommand = new Command("stop")
  .description("Stop Tomo daemon")
  .action(async () => {
    const { code, message } = await performStop();
    if (code === 0) console.log(message);
    else console.error(message);
    if (code !== 0) process.exit(code);
  });

/**
 * Persist a CLI-invoked restart's reason, attributing the initiating session
 * so the reason is delivered back to that session (and only there) after the
 * restart. The env var is stamped into every session's Bash environment by
 * the daemon; the --session flag exists as an explicit override. Terminal-run
 * restarts have neither → unattributed → legacy blessed-session delivery.
 * Exported for tests; `reasonFile`/`env` are injectable for the same reason.
 */
export function recordRestartReason(
  reason: string,
  explicitSession: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
  reasonFile: string = RESTART_REASON_FILE,
): void {
  const sessionKey = resolveRestartInitiator(explicitSession, env);
  writeRestartReasonFile(reasonFile, { reason, ...(sessionKey ? { sessionKey } : {}) });
}

/**
 * (Re)start Tomo through its LaunchAgent (kickstart, or bootstrap if it was
 * unloaded) and say how the channels came up. Shared by `tomo restart` and
 * `tomo start` with autostart on: a daemon started outside launchd would race
 * launchd's own, and since the plist restarts only failed exits, a start that
 * stopped on a setup problem waits for exactly this. False when it did not
 * come up (already printed why).
 */
export async function startThroughLaunchAgent(verb: "Started" | "Restarted"): Promise<boolean> {
  const askedAt = Date.now();
  try {
    if (verb === "Started") await startAutostartJob();
    else await restartAutostart();
  } catch (err) {
    console.error(`Failed to ${verb === "Started" ? "start" : "restart"} the LaunchAgent: ${(err as Error).message}`);
    // A daemon that came up and died between polls still left its reason.
    const { readStartupReport, startupReportPath } = await import("../startup-report.js");
    const { renderStartOutcome } = await import("./startup-view.js");
    const report = readStartupReport(startupReportPath(defaultRuntimePaths.tomoHome));
    if (report && report.startedAt >= askedAt - 1_000 && (report.state === "failed" || report.state === "crashed")) {
      for (const line of renderStartOutcome({ kind: "exited", code: null, report }, report.pid).lines) console.error(line);
    }
    return false;
  }
  // Same as `tomo start`: say how the channels came up, not just that a process exists.
  const { awaitLaunchedDaemon, renderStartOutcome } = await import("./startup-view.js");
  const { startupReportPath } = await import("../startup-report.js");
  const { pid, outcome } = await awaitLaunchedDaemon({
    reportPath: startupReportPath(defaultRuntimePaths.tomoHome),
    readPid: () => getRunningPidRecord()?.pid ?? null,
    isAlive: (candidate) => isPidAlive(candidate),
    since: askedAt,
  });
  if (pid === null) {
    const why = outcome.kind === "exited" ? renderStartOutcome(outcome, 0).lines : [];
    console.error([`${verb} the LaunchAgent, but Tomo did not come up.`, ...why, "`tomo status` and `tomo logs` show more."].join("\n"));
    return false;
  }
  const view = renderStartOutcome(outcome, pid);
  console.log(`${verb} Tomo (via LaunchAgent).`);
  for (const line of view.lines) (view.ok ? console.log : console.error)(line);
  return view.ok;
}

export const restartCommand = new Command("restart")
  .description("Restart Tomo daemon")
  .option("--reason <reason>", "Reason for restart (sent to agent after restart)")
  .option("--session <key>", `Session key the reason belongs to (defaults to $${TOMO_SESSION_KEY_ENV}, injected into every session's shell)`)
  .action(async (opts: { reason?: string; session?: string }) => {
    // The env pair decides whether deferring is safe at all; an explicit
    // --session is ATTRIBUTION and never the claim key. Filing under the
    // --session value was wrong: only the session that ran the command has
    // turn ends and tool results the daemon matches requests against, so
    // `tomo restart --session <other>` produced a request nobody could claim,
    // which sat until the sweep and never restarted anything.
    const deferTo = deferredRestartSessionKey();
    if (deferTo) {
      const request = createRestartRequest({
        sessionKey: deferTo.sessionKey,
        daemonPid: deferTo.daemonPid,
        reason: opts.reason,
        attributedSessionKey: resolveRestartInitiator(opts.session),
      });
      console.log(formatRestartRequestResult(request));
      return;
    }

    if (opts.reason) {
      recordRestartReason(opts.reason, opts.session);
    }

    if (isAutostartEnabled()) {
      if (!await startThroughLaunchAgent("Restarted")) process.exit(1);
      return;
    }

    const record = getRunningPidRecord();
    if (record) {
      const pid = record.pid;
      process.kill(pid, "SIGTERM");
      console.log(`Stopping Tomo (PID ${pid})…`);
      // Bounded, on the same budget as `tomo stop` and the LaunchAgent
      // restart. This was `while (isRunning(pid)) await sleep(300)` with no
      // deadline and no output: SIGTERM landing mid-turn against a hung SDK
      // query left `tomo restart` sitting at a blank prompt indefinitely.
      if (!await waitForExit(pid, DAEMON_STOP_TIMEOUT_MS) && isRecordedProcessLive(record)) {
        console.error(
          `Tomo (PID ${pid}) is still running ${Math.round(DAEMON_STOP_TIMEOUT_MS / 1000)}s after SIGTERM; `
          + `not starting a second daemon. Check \`tomo logs -f\`, or force it with: kill -9 ${pid}`,
        );
        process.exit(1);
      }
      console.log(`Stopped Tomo (PID ${pid})`);
    }
    // Import and run start as daemon
    const { spawn } = await import("node:child_process");
    const child = spawn(process.execPath, [process.argv[1], "start"], {
      stdio: "inherit",
    });
    child.on("exit", (code) => process.exit(code ?? 0));
  });

export const continuityCommand = new Command("continuity")
  .description("Manually trigger a continuity heartbeat")
  .action(() => {
    const pid = getRunningPidRecord()?.pid ?? null;
    if (!pid) {
      console.log("Tomo is not running. Start it with 'tomo start'.");
      return;
    }
    const triggerFile = join(TOMO_HOME, "continuity.trigger");
    writeFileSync(triggerFile, String(Date.now()));
    console.log("Continuity heartbeat triggered. Check logs: tomo logs -f");
  });

export const logsCommand = new Command("logs")
  .description("Tail Tomo logs")
  .option("-n, --lines <number>", "Number of lines", "50")
  .option("-f, --follow", "Follow log output", false)
  .action((opts) => {
    if (!existsSync(LOG_FILE)) {
      console.log("No log file found. Start Tomo with 'tomo start' first.");
      return;
    }

    const tailArgs = ["-n", opts.lines];
    // -F, not -f: follow the NAME. The log is rotated by renaming it
    // (src/log-rotation.ts), and -f would keep reading the renamed file.
    if (opts.follow) tailArgs.push("-F");
    tailArgs.push(LOG_FILE);

    const tail = spawn("tail", tailArgs, { stdio: ["ignore", "pipe", "inherit"] });
    // Tomo's own copy, not npx: outside Tomo's folder npx downloads one, or fails offline.
    const pretty = spawn(process.execPath, [
      createRequire(import.meta.url).resolve("pino-pretty/bin.js"),
      "--ignore", "pid,hostname,channel,chatTitle,session,sender,tool,agent,is_error,group,mentioned,images,documents",
      "--translateTime", "SYS:HH:MM:ss",
      "--messageFormat", "{if channel}[{channel}] {end}{if chatTitle}({chatTitle}) {end}{if session}→{session} {end}{if sender}{sender}: {end}{if agent}{agent} ▸ {end}{msg}",
    ], {
      stdio: ["pipe", "inherit", "inherit"],
    });
    tail.stdout.pipe(pretty.stdin);
    pretty.on("exit", (code) => process.exit(code ?? 0));
    tail.on("exit", () => pretty.stdin.end());
  });
