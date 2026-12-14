/**
 * The environment a child process of the daemon starts with.
 *
 * Loading the OpenCode runtime (runtime/opencode/load.ts: only with
 * `runtimes.opencode.enabled`, at daemon start) changes the daemon's own
 * environment in two ways:
 *
 * - WHILE THE IMPORT RUNS, the four `XDG_*_HOME` variables and `TMPDIR` point
 *   into Tomo's OpenCode folder (the loader puts them back when it is done).
 *   Parts of the daemon are already running by then (the continuity runner,
 *   the version check, recovered sub-sessions), and a child one of them
 *   starts in that window must not take those folders for its own.
 * - FOR AS LONG AS THE DAEMON LIVES, `OPENCODE_TEST_HOME` is Tomo's folder:
 *   OpenCode reads it every time it asks for its home, so it cannot be put
 *   back. Only OpenCode reads it, but a child that inherited it and ran an
 *   `opencode` command would take Tomo's folder for its home.
 *
 * So every place the daemon starts a process, or builds an environment for
 * one, takes it from here (tests/child-env.test.ts holds the list), and the
 * child gets each of those variables as the daemon itself was started with
 * it, set or not.
 *
 * UNTIL THE LOADER IS ABOUT TO RUN (`opencodeLoadStarts`), NOTHING IS
 * CHANGED, which is every daemon with the switch off: `inheritedEnv()` is
 * `undefined`, so a child that was given no `env` is still given none and
 * inherits as it always did, and `childEnv()` is the plain copy the callers
 * that build an environment made before.
 */

/** The same name as `OPENCODE_HOME_ENV` (runtime/opencode/load.ts), which is not imported outside its folder. */
export const OPENCODE_HOME_ENV_NAME = "OPENCODE_TEST_HOME";
/** What the loader points elsewhere for the length of the import (the keys of its `opencodeGlobalDirs().xdg`, and `TMPDIR`). */
export const OPENCODE_LOAD_ENV_NAMES = ["XDG_DATA_HOME", "XDG_CACHE_HOME", "XDG_CONFIG_HOME", "XDG_STATE_HOME", "TMPDIR"] as const;

/** Set once the loader has been started: what the home variable was before. */
let home: { before: string | undefined } | undefined;
/** Set while an import is in flight: what the variables it moves were before. */
let loading: Map<string, string | undefined> | undefined;

/**
 * Call right before the OpenCode runtime is loaded, and call what it returns
 * when the load has ended, however it ended. For the home variable only the
 * first call counts: later, the value is the loader's.
 */
export function opencodeLoadStarts(env: NodeJS.ProcessEnv = process.env): () => void {
  home ??= { before: env[OPENCODE_HOME_ENV_NAME] };
  const saved = new Map(OPENCODE_LOAD_ENV_NAMES.map((name) => [name as string, env[name]]));
  loading = saved;
  return () => { if (loading === saved) loading = undefined; };
}

function restore(env: NodeJS.ProcessEnv, name: string, before: string | undefined): void {
  if (before === undefined) delete env[name];
  else env[name] = before;
}

/** Put the daemon's own variables in `env` (in place) back to what the daemon was started with. Nothing while OpenCode was never loaded. */
export function withoutDaemonOwnedEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  if (!home) return env;
  restore(env, OPENCODE_HOME_ENV_NAME, home.before);
  if (loading) for (const [name, before] of loading) restore(env, name, before);
  return env;
}

/** A copy of `env` for a child: without what only the daemon's own process may hold. For a caller that builds an environment anyway. */
export function childEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  return withoutDaemonOwnedEnv({ ...env });
}

/**
 * The `env` option for a child that is given no environment of its own:
 * `undefined` (the child inherits, exactly as with no option) until the
 * loader has been started, `childEnv()` from then on.
 */
export function inheritedEnv(): NodeJS.ProcessEnv | undefined {
  return home ? childEnv() : undefined;
}

/** For tests: as in a process that never loaded OpenCode. */
export function resetChildEnvForTests(): void {
  home = undefined;
  loading = undefined;
}
