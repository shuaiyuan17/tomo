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

/** `cause` carries the syntax error or errno to show. */
export class ConfigReadError extends Error {
  readonly path: string;
  constructor(path: string, cause: unknown) {
    super(`config file could not be read: ${path}`, { cause });
    this.name = "ConfigReadError";
    this.path = path;
  }
}

/** Undefined only when absent: read as `{}`, a failed read would make the next save drop every other key. */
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

/** No path override: a test relying on one would hit the real ~/.tomo on a build without it; tests isolate by $HOME. */
export function saveConfig(cfg: Record<string, unknown>): void {
  // Re-read at write time, under the config lock, and write a three-way merge,
  // so neither a hand edit nor the daemon's writes are reverted; `cfg` is then
  // updated to what was written, the next merge's base.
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

/** `backupFileIfExistsSync` is content-blind. Reports rather than throws, for `--force` callers. */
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
