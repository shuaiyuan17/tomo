import { existsSync, lstatSync, readFileSync, statSync } from "node:fs";
import { dirname } from "node:path";
import { defaultRuntimePaths } from "../runtime-paths.js";
import { errorMessage } from "../error-text.js";
import { issues } from "./validate.js";

const CONFIG_PATH = defaultRuntimePaths.configPath;

/**
 * Why config.json could not be looked at, when `loadConfigFile` would read
 * that as "no config file". `existsSync` is false for a missing file, but
 * also for a dangling symlink (a config kept on a disk that is not mounted)
 * or an untraversable directory. Only `backup.dir` asks: elsewhere "no file"
 * means defaults, but here the default is the disk the setting avoids.
 */
export function configFileInaccessible(): string | null {
  try {
    statSync(CONFIG_PATH);
    return null;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT") {
      // Absent, or behind a dangling link: the file itself or any directory
      // on the way (`~/.tomo` linked onto an unmounted disk). Find the deepest
      // component that is there; it is a dangling link, or the file is absent.
      for (let p = CONFIG_PATH; ; p = dirname(p)) {
        try {
          const entry = lstatSync(p);
          if (!entry.isSymbolicLink()) return null; // simply absent
          try {
            statSync(p);
            return null; // a working link; what is missing is below it
          } catch {
            return `${p} is a dangling symlink, so ${CONFIG_PATH} cannot be read`;
          }
        } catch {
          if (dirname(p) === p) return null;
        }
      }
    }
    return `${CONFIG_PATH} cannot be read (${code ?? errorMessage(err)})`;
  }
}

let configReadError = false;

/**
 * The config file could not be read at all (a disk error, a link onto a disk
 * that is not mounted, a permission), as opposed to bad JSON or bad values:
 * worth a retry rather than waiting for the person.
 */
export function configFileUnreadable(): boolean {
  return configReadError || configFileInaccessible() !== null;
}

/** config.json as an object; a file that cannot be read or parsed is one issue and counts as empty. */
export function loadConfigFile(): Record<string, unknown> {
  if (!existsSync(CONFIG_PATH)) return {};
  let text: string;
  try {
    text = readFileSync(CONFIG_PATH, "utf-8");
  } catch (err) {
    configReadError = true;
    issues.push(`${CONFIG_PATH} could not be read: ${errorMessage(err)} (ignoring the file)`);
    return {};
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    issues.push(`${CONFIG_PATH} is not valid JSON: ${errorMessage(err)} (ignoring the file)`);
    return {};
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    issues.push(`${CONFIG_PATH} must contain a JSON object (got ${Array.isArray(parsed) ? "an array" : typeof parsed}; ignoring the file)`);
    return {};
  }
  return parsed as Record<string, unknown>;
}
