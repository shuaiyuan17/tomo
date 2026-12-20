import { isAbsolute, join } from "node:path";
import { defaultRuntimePaths } from "../runtime-paths.js";

/** The home directory, resolved once at load. */
export const HOME = defaultRuntimePaths.homeDir;

/** `$VAR` / `${VAR}` / leading `~` expansion; callers decide what a path still
 *  relative afterwards means. An unset variable expands to "", as in a shell. */
export function expandUserPath(rawPath: string): string {
  const withEnv = rawPath.replace(/\$(\w+)|\$\{([^}]+)\}/g, (_match, bare: string | undefined, braced: string | undefined) => {
    const name = bare ?? braced ?? "";
    return process.env[name] ?? "";
  });
  return expandTilde(withEnv, HOME);
}

/** A leading `~` or `~/` onto `home`; anything else as it is. The caller
 *  picks `home`: most use HOME (resolved once at load), memory.contentFileRoots
 *  asks `homedir()` each time. */
export function expandTilde(path: string, home: string): string {
  return path === "~" ? home : path.startsWith("~/") ? join(home, path.slice(2)) : path;
}

/** A user path, with a relative one read against the Tomo home. */
export function expandConfigPath(rawPath: string): string {
  const withHome = expandUserPath(rawPath);
  return isAbsolute(withHome) ? withHome : join(defaultRuntimePaths.tomoHome, withHome);
}
