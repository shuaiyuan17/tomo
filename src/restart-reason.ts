import { existsSync, mkdirSync, readFileSync, unlinkSync } from "node:fs";
import { dirname } from "node:path";
import { writeFileAtomicSync } from "./fs-utils.js";

/**
 * A restart reason ("what I was doing") is delivered on boot only to the
 * session that initiated it; elsewhere it would leak that context. The
 * initiator rides TOMO_SESSION_KEY, set on every SDK child and inherited by
 * its Bash. Unattributed restarts go to the current blessed session.
 *
 * The reason file is plain text for any binary version; attribution sits in a
 * sidecar that echoes the reason it was written for, so a stale sidecar left
 * by a rollback degrades to unattributed, never to a wrong session.
 */

/** Env var naming the session whose SDK child process (and Bash subshells)
 *  is running; the restart CLI reads it to attribute the initiator. */
export const TOMO_SESSION_KEY_ENV = "TOMO_SESSION_KEY";

/**
 * An env var outlives its daemon: a captured environment would defer a
 * restart no daemon watches. Pairing the key with this PID lets the CLI check
 * it against the pidfile.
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

/**
 * An unattributed write removes any stale sidecar. Sidecar first, each file
 * replaced whole: a cut write never delivers half a reason unattributed.
 */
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

/** Read and delete. Null when absent or blank; a bad or mismatched sidecar degrades to unattributed. */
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
