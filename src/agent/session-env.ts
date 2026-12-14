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
 * Variables that describe THIS daemon process and must not reach a session's
 * shell. `TOMO_LOG_FILE` is the one that bit: launchd sets it for the daemon,
 * every Bash command a session ran inherited it, and a development checkout
 * started from such a shell (`node dist/cli.js start --foreground` in a
 * worktree) wrote its whole log, test bot's fatal errors included, into the
 * production `~/.tomo/logs/tomo.log` — a second writer the log rotation would
 * otherwise have to share the file with.
 */
export const DAEMON_ONLY_ENV = ["TOMO_LOG_FILE"] as const;

export function withoutDaemonOnlyEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  for (const name of DAEMON_ONLY_ENV) delete env[name];
  // The daemon's own once the OpenCode runtime is loaded (child-env.ts); untouched until then.
  return withoutDaemonOwnedEnv(env);
}

/** Write the session's identity into `env` (in place); nothing without a key. */
export function stampSessionIdentity(env: NodeJS.ProcessEnv, sessionKey: string | undefined): void {
  // Stamp the session's own key into its SDK child env. The Bash tool
  // inherits it, so CLI commands a session runs (`tomo restart --reason ...`)
  // can attribute their initiator — that's how a restart reason finds its way
  // back to the session that asked for the restart instead of a blessed
  // default session. See src/restart-reason.ts.
  if (sessionKey) {
    env[TOMO_SESSION_KEY_ENV] = sessionKey;
    // Pair it with our own PID so a `tomo restart` run from this session can
    // prove the daemon that stamped it is the one still running, rather than
    // trusting an env var that any descendant shell inherits forever.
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
