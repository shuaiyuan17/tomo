/**
 * The environment a daemon child starts with. Loading the OpenCode runtime
 * points `XDG_*_HOME` and `TMPDIR` into Tomo's OpenCode folder while it
 * imports, and sets `OPENCODE_TEST_HOME` for good; a child must not inherit
 * either. So every spawn takes its environment from here (the list is in
 * tests/child-env.test.ts), with those variables as the daemon started with
 * them. Until the loader starts, `inheritedEnv()` is `undefined`.
 */

/** The same name as `OPENCODE_HOME_ENV` (runtime/opencode/load.ts), which is not imported outside its folder. */
export const OPENCODE_HOME_ENV_NAME = "OPENCODE_TEST_HOME";
/** What the loader points elsewhere for the length of the import (the keys of its `opencodeGlobalDirs().xdg`, and `TMPDIR`). */
export const OPENCODE_LOAD_ENV_NAMES = ["XDG_DATA_HOME", "XDG_CACHE_HOME", "XDG_CONFIG_HOME", "XDG_STATE_HOME", "TMPDIR"] as const;

/** Set once the loader has been started: what the home variable was before. */
let home: { before: string | undefined } | undefined;
/** Set while an import is in flight: what the variables it moves were before. */
let loading: Map<string, string | undefined> | undefined;

/** Right before the load; call the result when it ends. For the home variable only the first call counts. */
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

/** A copy of `env` for a child, without what only the daemon's own process may hold. */
export function childEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  return withoutDaemonOwnedEnv({ ...env });
}

/** `undefined` (plain inheritance) until the loader started, `childEnv()` after. */
export function inheritedEnv(): NodeJS.ProcessEnv | undefined {
  return home ? childEnv() : undefined;
}

/** For tests: as in a process that never loaded OpenCode. */
export function resetChildEnvForTests(): void {
  home = undefined;
  loading = undefined;
}
