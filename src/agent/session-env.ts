/** The runtime-neutral part of a session's shell env; `buildSdkEnv` adds Claude's variables, other runtimes call `sessionShellEnv`. */

import { TOMO_DAEMON_PID_ENV, TOMO_SESSION_KEY_ENV } from "../restart-reason.js";
import { withoutDaemonOwnedEnv } from "../child-env.js";

/** Daemon-only variables: an inherited `TOMO_LOG_FILE` would make a dev checkout write into the production log. */
const DAEMON_ONLY_ENV = ["TOMO_LOG_FILE"] as const;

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

/** The daemon's env for a session's shells: no daemon-only variable, plus the session key and daemon pid; credentials pass through, as on Claude. */
export function sessionShellEnv(sessionKey: string | undefined): NodeJS.ProcessEnv {
  const env = withoutDaemonOnlyEnv({ ...process.env });
  stampSessionIdentity(env, sessionKey);
  return env;
}
