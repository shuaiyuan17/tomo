import { statSync } from "node:fs";
import { defaultRuntimePaths } from "../runtime-paths.js";
import {
  DAEMON_STOP_TIMEOUT_MS,
  isPidAlive,
  isRecordedProcessLive,
  readLivePidFileRecord,
  waitForExit,
  type PidFileRecord,
} from "./pidfile.js";

const PID_FILE = defaultRuntimePaths.pidFile;

// Liveness lives in one place (pidfile.ts; see isPidAlive there).
export { isPidAlive, isRecordedProcessLive, waitForExit, DAEMON_STOP_TIMEOUT_MS };

/**
 * Null when absent or stale (the process is gone or its pid recycled), stale
 * files removed under the lock. EPERM from a cross-uid daemon is alive.
 */
export function getRunningPidRecord(pidFile = PID_FILE): PidFileRecord | null {
  return readLivePidFileRecord(pidFile);
}

/** PID from the daemon's pid file, or null if absent/stale (stale files are removed). */
export function getRunningPid(pidFile = PID_FILE): number | null {
  return getRunningPidRecord(pidFile)?.pid ?? null;
}

export interface DaemonStatus {
  pid: number | null;
  /** Milliseconds since the pid file was written. Null when not running. */
  uptimeMs: number | null;
}

export function getDaemonStatus(pidFile = PID_FILE): DaemonStatus {
  const pid = getRunningPid(pidFile);
  if (!pid) return { pid: null, uptimeMs: null };
  let uptimeMs: number | null = null;
  try {
    // Clamp: mtime can be a fraction ahead of Date.now() right after the
    // pid file is written (filesystem timestamp granularity).
    uptimeMs = Math.max(0, Date.now() - statSync(pidFile).mtimeMs);
  } catch { /* pid file raced away; report running without uptime */ }
  return { pid, uptimeMs };
}
