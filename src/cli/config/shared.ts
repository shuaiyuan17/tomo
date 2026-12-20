import { lstatSync, mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import { MODEL_ALIASES, modelLabel } from "../../models.js";
import { backupFileIfExistsSync, rewriteTargetSync, writeJsonAtomicSync, isEnoent } from "../../fs-utils.js";
import { defaultRuntimePaths } from "../../runtime-paths.js";
import { threeWayMerge, withConfigLockSync } from "../../config-file.js";

const paths = defaultRuntimePaths;
export const CONFIG_PATH = paths.configPath;
export const CONFIG_BACKUP_PATH = paths.configBackupPath;
export const SESSIONS_DIR = paths.sessionsDir;
export const SDK_SESSIONS_DIR = paths.sdkSessionsDir;

export const MODELS = MODEL_ALIASES;

/**
 * The config file exists but could not be turned into an object. Carries the
 * underlying error as `cause` so callers can show the syntax error (or the
 * errno) that a user has to fix by hand.
 */
export class ConfigReadError extends Error {
  readonly path: string;
  constructor(path: string, cause: unknown) {
    super(`config file could not be read: ${path}`, { cause });
    this.name = "ConfigReadError";
    this.path = path;
  }
}

/**
 * Read the config, or return undefined when there is no file at all.
 *
 * Absent is a normal state (a fresh install); anything else (EACCES, EIO, a
 * trailing comma from a hand edit) is a failure, not emptiness. Read as `{}`,
 * every menu's read-modify-write would save a config holding only the key just
 * edited, destroying the token, allowlists, MCP servers and auth.
 */
function readConfigFile(path: string): Record<string, unknown> | undefined {
  let raw: string;
  try {
    raw = readFileSync(path, "utf-8");
  } catch (err) {
    // A symlink whose target is gone also reads ENOENT: it is not "no config".
    if (isEnoent(err) && !lstatSync(path, { throwIfNoEntry: false })) return undefined;
    throw new ConfigReadError(path, err);
  }
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch (err) {
    throw new ConfigReadError(path, err);
  }
  if (data === null || typeof data !== "object" || Array.isArray(data)) {
    throw new ConfigReadError(path, new Error("config root is not a JSON object"));
  }
  return data as Record<string, unknown>;
}

/** What each object `loadConfig` returned looked like on disk, so a later
 *  `saveConfig` can merge only the fields the editor actually changed. */
const loadedSnapshots = new WeakMap<object, string>();

/** Throws {@link ConfigReadError} when the file exists but is unreadable. */
export function loadConfig(): Record<string, unknown> {
  const cfg = readConfigFile(CONFIG_PATH) ?? {};
  loadedSnapshots.set(cfg, JSON.stringify(cfg));
  return cfg;
}

let savesThisProcess = 0;

/** How many times {@link saveConfig} has written in this process, so the
 *  menu's closing line can tell "nothing saved" from "saved, then failed". */
export function configSaveCount(): number {
  return savesThisProcess;
}

/**
 * Neither this nor {@link loadConfig} takes a path override: a test isolated
 * by a path parameter would, run against a build without it, write the
 * developer's real ~/.tomo/config.json. Tests isolate by $HOME instead (see
 * tests/cli-config-write-guard.test.ts), which holds on every revision.
 */
export function saveConfig(cfg: Record<string, unknown>): void {
  // Re-read the file at write time (readConfigFile throws if it no longer
  // parses), since it can be hand-edited while the menu is open. Rotating the
  // backup from an unparseable file would replace a good `.bak` with a broken
  // one, and writing over content never understood would drop its keys.
  //
  // The daemon writes the same file (group activation, /model, owner-session
  // adoption), so writing `cfg` whole would revert its changes since this menu
  // loaded. Under the shared config lock, write a field-level three-way merge
  // of (what we loaded, what we want, what is there now), then update `cfg` in
  // place to what was written so the next save merges against the right base.
  mkdirSync(dirname(CONFIG_PATH), { recursive: true });
  withConfigLockSync(CONFIG_PATH, () => {
    const theirs = readConfigFile(CONFIG_PATH) ?? {};
    const snapshot = loadedSnapshots.get(cfg);
    const base = snapshot === undefined ? {} : JSON.parse(snapshot) as Record<string, unknown>;
    const merged = threeWayMerge(base, cfg, theirs) as Record<string, unknown>;
    backupFileIfExistsSync(CONFIG_PATH, CONFIG_BACKUP_PATH, { mode: 0o600 });
    writeJsonAtomicSync(rewriteTargetSync(CONFIG_PATH), merged, { mode: 0o600 });
    for (const key of Object.keys(cfg)) if (!(key in merged)) delete cfg[key];
    Object.assign(cfg, JSON.parse(JSON.stringify(merged)) as Record<string, unknown>);
    loadedSnapshots.set(cfg, JSON.stringify(merged));
    savesThisProcess++;
  });
}

/**
 * Rotate `path` into `backupPath` only if it currently parses:
 * `backupFileIfExistsSync` is content-blind, and would replace the one good
 * backup with a broken file. Callers that overwrite regardless
 * (`tomo init --force`) want to skip the rotation, not abort, so this reports
 * rather than throws. Returns true when a backup was taken.
 */
export function backupConfigIfParseableSync(path: string, backupPath: string): boolean {
  try {
    if (readConfigFile(path) === undefined) return false; // nothing there yet
  } catch {
    return false; // unparseable: keep whatever backup already exists
  }
  backupFileIfExistsSync(path, backupPath, { mode: 0o600 });
  return true;
}

export { modelLabel };
