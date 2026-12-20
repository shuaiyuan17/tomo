import { existsSync, mkdirSync, readFileSync, unlinkSync } from "node:fs";
import { dirname } from "node:path";
import { writeFileAtomicSync } from "./fs-utils.js";

/**
 * Restart-reason persistence with initiator attribution.
 *
 * A restart reason often encodes "what I was doing and should resume", so on
 * boot it is delivered to the session that initiated the restart, and only
 * there: anywhere else it leaks that session's context (worst case, private
 * DM context into a group) and reads like the receiver's own pending work.
 *
 * Attribution rides an env var: every live session's SDK child process is
 * spawned with TOMO_SESSION_KEY=<its session key> (buildSdkEnv in
 * agent/sdk-options.ts), which the Bash tool inherits, so `tomo restart
 * --reason ...` from a session's shell knows its initiator without model
 * cooperation. Restarts with no attributable initiator (auto-update from a
 * terminal, a human typing `tomo restart`) stay unattributed and go to the
 * current blessed session.
 *
 * On-disk format: the reason file is always plain text, readable by older and
 * newer binaries alike (rollback and upgrade). Attribution lives in a sidecar
 * (`<reason-file>.session`) that echoes the reason text it was written for: an
 * older binary never removes the sidecar, so after a rollback a stale one
 * could attach itself to a different reason written later. The echo check
 * degrades that case, and any missing or garbage sidecar, to an unattributed
 * reason, never to a crash or a wrong session.
 */

/** Env var naming the session whose SDK child process (and Bash subshells)
 *  is running; the restart CLI reads it to attribute the initiator. */
export const TOMO_SESSION_KEY_ENV = "TOMO_SESSION_KEY";

/**
 * Env var carrying the PID of the daemon that spawned the session.
 *
 * Attribution (TOMO_SESSION_KEY) and liveness are different questions, and
 * the deferred-restart path needs the second. An env var outlives its daemon:
 * a terminal or script that captured a session's environment still carries a
 * plausible session key, and deferring there would write a request file no
 * live daemon watches, print "restart scheduled", and never restart.
 *
 * Pairing the key with the spawning daemon's PID makes the claim checkable
 * against the pidfile: same PID and still running means a daemon that can
 * observe the request stamped this environment.
 */
export const TOMO_DAEMON_PID_ENV = "TOMO_DAEMON_PID";

export interface RestartReason {
  reason: string;
  /** The initiating session, when attributable. */
  sessionKey?: string;
}

export function restartReasonSessionFile(reasonFile: string): string {
  return `${reasonFile}.session`;
}

/** Resolve the initiator for a CLI-invoked restart: an explicit --session
 *  value wins, else the TOMO_SESSION_KEY the daemon stamped into the
 *  invoking session's shell. Undefined (terminal, auto-update) = unattributed. */
export function resolveRestartInitiator(
  explicitSession: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  return explicitSession?.trim() || env[TOMO_SESSION_KEY_ENV]?.trim() || undefined;
}

/** Persist a restart reason: plain-text reason file (always), plus the
 *  attribution sidecar when a session key is known. An unattributed write
 *  removes any stale sidecar so it can never attach to the new reason.
 *  The sidecar goes first and each file is replaced whole: a write cut
 *  short leaves the previous reason, or a sidecar with no reason of its
 *  own, never half a reason delivered unattributed. */
export function writeRestartReasonFile(file: string, entry: RestartReason): void {
  mkdirSync(dirname(file), { recursive: true });
  const sidecar = restartReasonSessionFile(file);
  if (entry.sessionKey) {
    writeFileAtomicSync(sidecar, JSON.stringify({ sessionKey: entry.sessionKey, reason: entry.reason }));
  } else {
    removeQuietly(sidecar);
  }
  writeFileAtomicSync(file, entry.reason);
}

/**
 * Read-and-delete the reason file and its attribution sidecar. Returns null
 * when the reason is absent or blank (an orphaned sidecar is cleaned up
 * regardless). Attribution is best-effort: a missing, unreadable, malformed,
 * or reason-mismatched sidecar degrades to an unattributed reason.
 */
export function consumeRestartReasonFile(file: string): RestartReason | null {
  const sidecar = restartReasonSessionFile(file);
  const rawReason = readQuietly(file);
  const rawSidecar = readQuietly(sidecar);
  removeQuietly(file);
  removeQuietly(sidecar);

  const reason = rawReason?.trim();
  if (!reason) return null;

  const sessionKey = sidecarSessionKey(rawSidecar, reason);
  return sessionKey ? { reason, sessionKey } : { reason };
}

/** Extract the attributed session key from sidecar content, or undefined for
 *  anything less than a well-formed sidecar whose reason echo matches. */
function sidecarSessionKey(rawSidecar: string | null, reason: string): string | undefined {
  if (!rawSidecar) return undefined;
  try {
    const parsed: unknown = JSON.parse(rawSidecar);
    if (parsed === null || typeof parsed !== "object") return undefined;
    const { sessionKey, reason: echo } = parsed as { sessionKey?: unknown; reason?: unknown };
    if (typeof sessionKey !== "string" || typeof echo !== "string") return undefined;
    // Stale-sidecar guard: only honor attribution written for this reason.
    if (echo.trim() !== reason) return undefined;
    const key = sessionKey.trim();
    // Session keys never contain whitespace; anything else is garbage.
    return key !== "" && !/\s/.test(key) ? key : undefined;
  } catch {
    return undefined;
  }
}

function readQuietly(file: string): string | null {
  if (!existsSync(file)) return null;
  try {
    return readFileSync(file, "utf-8");
  } catch {
    return null;
  }
}

function removeQuietly(file: string): void {
  try {
    unlinkSync(file);
  } catch {
    /* ignore */
  }
}
