/**
 * The one place that loads the OpenCode runtime into this process, and the
 * only dynamic `import()` under src/runtime/opencode (eslint.config.js).
 *
 * OpenCode is not a dependency of tomo-ai (install.ts): it is imported by
 * file URL from the folder it was installed into, and only the version this
 * build names is loaded.
 *
 * WHY THE ENVIRONMENT IS TOUCHED. OpenCode works out its global folders once,
 * when its module is first evaluated, from `XDG_DATA_HOME`, `XDG_CACHE_HOME`,
 * `XDG_CONFIG_HOME` and `XDG_STATE_HOME` (`@opencode/util` global-roots.js),
 * and has no option for them. So those four point into Tomo's own data folder
 * for the length of the first import and are put back in `finally`: nothing
 * of OpenCode's lands in, or is read from, the owner's `~/.config/opencode`,
 * `~/.local/share/opencode`, `~/.local/state/opencode` or `~/.cache/opencode`.
 * Its temp folder is fixed in the same moment, as `opencode` under the
 * system's temp folder (it only makes the folder; generated images are staged
 * there): `TMPDIR` points into the data folder for the import too.
 *
 * `OPENCODE_TEST_HOME` is what OpenCode takes for the home folder, and it
 * reads it EVERY TIME it asks (`~/.agents`, `~` in a path), not once: it
 * cannot be put back, and stays set for as long as the process lives. Only
 * OpenCode reads it, but every child the daemon starts inherits it, and an
 * `opencode` command run by one of them would take Tomo's folder for its
 * home. The plugin's shell hook drops it from a command's environment;
 * whoever first calls `loadOpencode` (the wiring, a later change) must drop
 * it from the environment of the other children it builds, the Claude
 * path's among them. Nothing calls this yet, so no child sees it today.
 *
 * The other variables are process-wide while the import runs. The caller
 * loads at daemon start, before any channel ingests, so no child process is
 * spawned inside that window and inherits them.
 */
import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { opencodeSdkEntry, OPENCODE_SDK_PACKAGE, OPENCODE_SDK_VERSION } from "./install.js";

/** What Tomo uses of the `@opencode/sdk` module. The host it creates is narrowed in host.ts. */
export interface OpencodeModule {
  OpenCode: { create(options: Record<string, unknown>): Promise<unknown> };
}

export interface LoadOpencodeOptions {
  /** The installed runtime: the folder holding `node_modules` (`opencodeRuntimeDir`). */
  runtimeDir: string;
  /** Tomo's folder for what OpenCode keeps outside its state dir (`<tomoHome>/data/opencode`). */
  dataDir: string;
  /** The environment to set and restore. `process.env` unless a test says otherwise. */
  env?: NodeJS.ProcessEnv;
  /** The import itself, for tests. */
  importModule?: (url: string) => Promise<unknown>;
}

const XDG_FOLDERS = {
  XDG_DATA_HOME: "data",
  XDG_CACHE_HOME: "cache",
  XDG_CONFIG_HOME: "config",
  XDG_STATE_HOME: "state",
} as const;

export const OPENCODE_HOME_ENV = "OPENCODE_TEST_HOME";

/** The folders OpenCode is pointed at, under `dataDir`. */
export function opencodeGlobalDirs(dataDir: string): { xdg: Record<keyof typeof XDG_FOLDERS, string>; home: string; tmp: string } {
  const xdg = Object.fromEntries(Object.entries(XDG_FOLDERS).map(([name, folder]) => [name, join(dataDir, "xdg", folder)])) as Record<keyof typeof XDG_FOLDERS, string>;
  return { xdg, home: join(dataDir, "home"), tmp: join(dataDir, "tmp") };
}

/** One load per process: a second import would not move the folders the first one fixed. */
let loaded: { key: string; module: Promise<OpencodeModule> } | undefined;
/** The folders of an import that was started, whether or not it came through: part of OpenCode may have been evaluated with them. */
let imported: string | undefined;

/**
 * Import the pinned runtime from `runtimeDir`. Refuses, before anything is
 * imported, a runtime that is not there or is another version. A second call
 * with the same folders gives the same module; with other folders it throws,
 * because the first import already decided where OpenCode writes.
 */
export function loadOpencode(options: LoadOpencodeOptions): Promise<OpencodeModule> {
  const key = `${options.runtimeDir}\n${options.dataDir}`;
  if ((loaded && loaded.key !== key) || (imported !== undefined && imported !== key)) {
    return Promise.reject(new Error("The OpenCode runtime is already loaded from another folder in this process"));
  }
  if (loaded) return loaded.module;
  const module = importOpencode(options, () => { imported = key; });
  // A failed load may be tried again, with the same folders: an import that began may already have fixed them (`imported`).
  loaded = { key, module };
  module.catch(() => { if (loaded?.module === module) loaded = undefined; });
  return module;
}

async function importOpencode(options: LoadOpencodeOptions, importing: () => void): Promise<OpencodeModule> {
  const env = options.env ?? process.env;
  const entry = opencodeSdkEntry(options.runtimeDir);
  const version = installedVersion(options.runtimeDir);
  if (version !== OPENCODE_SDK_VERSION) {
    throw new Error(`${OPENCODE_SDK_PACKAGE} in ${options.runtimeDir} is version ${version ?? "unknown"}, and this Tomo runs on exactly ${OPENCODE_SDK_VERSION}. Run \`tomo runtime install opencode\`.`);
  }

  const dirs = opencodeGlobalDirs(options.dataDir);
  for (const dir of [...Object.values(dirs.xdg), dirs.home, dirs.tmp]) mkdirSync(dir, { recursive: true, mode: 0o700 });

  const saved = new Map<string, string | undefined>();
  for (const [name, dir] of [...Object.entries(dirs.xdg), ["TMPDIR", dirs.tmp] as const]) {
    saved.set(name, env[name]);
    env[name] = dir;
  }
  env[OPENCODE_HOME_ENV] = dirs.home;
  try {
    importing();
    const module = await (options.importModule ?? ((url: string) => import(url)))(pathToFileURL(entry).href);
    const create = (module as { OpenCode?: { create?: unknown } } | null)?.OpenCode?.create;
    if (typeof create !== "function") throw new Error(`${OPENCODE_SDK_PACKAGE} ${version} has no OpenCode.create`);
    return module as OpencodeModule;
  } finally {
    for (const [name, value] of saved) {
      if (value === undefined) delete env[name];
      else env[name] = value;
    }
  }
}

/** The version the installed package names for itself; undefined when it names none. */
function installedVersion(runtimeDir: string): string | undefined {
  const pkg = JSON.parse(readFileSync(join(runtimeDir, "node_modules", ...OPENCODE_SDK_PACKAGE.split("/"), "package.json"), "utf-8")) as { version?: unknown };
  return typeof pkg.version === "string" ? pkg.version : undefined;
}

/** For tests: forget the load, so the next call imports again. */
export function resetOpencodeLoadForTests(): void {
  loaded = undefined;
  imported = undefined;
}
