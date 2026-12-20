/**
 * The part of a session's shell environment that does not depend on the
 * runtime serving it: the daemon's env without what only describes the daemon,
 * plus the session's own identity. `buildSdkEnv` (sdk-options.ts) builds the
 * Claude child's env from these pieces and adds the Claude-specific variables
 * between them; another runtime calls `sessionShellEnv`.
 */

import { TOMO_DAEMON_PID_ENV, TOMO_SESSION_KEY_ENV } from "../restart-reason.js";
import { withoutDaemonOwnedEnv } from "../child-env.js";

/**
 * Variables that describe this daemon process and must not reach a session's
 * shell. Launchd sets `TOMO_LOG_FILE` for the daemon; inherited by a session's
 * Bash, it would make a development checkout started from that shell write its
 * whole log into the production `~/.tomo/logs/tomo.log`, a second writer the
 * log rotation does not expect.
 */
export const DAEMON_ONLY_ENV = ["TOMO_LOG_FILE"] as const;

export function withoutDaemonOnlyEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  for (const name of DAEMON_ONLY_ENV) delete env[name];
  // The daemon's own once the OpenCode runtime is loaded (child-env.ts); untouched until then.
  return withoutDaemonOwnedEnv(env);
}

/** Write the session's identity into `env` (in place); nothing without a key. */
export function stampSessionIdentity(env: NodeJS.ProcessEnv, sessionKey: string | undefined): void {
  // The Bash tool inherits these, so a CLI command a session runs (`tomo restart
  // --reason ...`) is attributed to that session (src/restart-reason.ts).
  if (sessionKey) {
    env[TOMO_SESSION_KEY_ENV] = sessionKey;
    // The pid lets `tomo restart` prove the daemon that stamped the key is the
    // one still running; every descendant shell inherits the key forever.
    env[TOMO_DAEMON_PID_ENV] = String(process.pid);
  }
}

/**
 * A copy of the daemon's env for a session's shells: no daemon-only variable,
 * and the session's key and this daemon's pid when there is a key. Everything
 * else the daemon holds is passed through, credentials included, as on the
 * Claude path.
 */
export function sessionShellEnv(sessionKey: string | undefined): NodeJS.ProcessEnv {
  const env = withoutDaemonOnlyEnv({ ...process.env });
  stampSessionIdentity(env, sessionKey);
  return env;
}
