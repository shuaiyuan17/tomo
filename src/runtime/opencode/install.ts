/**
 * The OpenCode runtime is not a dependency of tomo-ai: it is about 330
 * packages and 360 MB on disk, for a feature that is off by default. It is
 * installed on demand (`tomo runtime install opencode`) into
 * `<tomoHome>/data/opencode/runtime/`, from the `package.json` and
 * `package-lock.json` shipped in `contrib/opencode-runtime/`, with `npm ci`:
 * every version and integrity hash is the lockfile's, never resolved fresh.
 *
 * `--ignore-scripts`: the one install script in the tree (@parcel/watcher's
 * build-from-source fallback) does nothing when its prebuilt binary is there,
 * and the installed tree is the same with and without it, so no package's
 * script runs on the owner's machine.
 *
 * npm never runs in the live folder. It runs in a staging folder this file
 * creates fresh beside it, and the result is renamed into place only once it
 * is checked: a failed install leaves the previous one working, and nothing
 * left in the live folder (a link named node_modules, an .npmrc) is ever in
 * npm's way. The owner's own npm settings are left alone: a proxy or a mirror
 * may be what reaches the registry, and the lockfile's hashes hold whatever
 * serves the tarballs.
 *
 * Nothing here imports the runtime: this file only puts it on disk and says
 * what is there.
 */
import { chmodSync, copyFileSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { liveRestorePid, restoreLockPath } from "../../cli/backup-restore.js";
import { acquireMaintenanceLock, maintenanceLockPath, type MaintenanceLock } from "../../db/lock.js";
import { isEnoent } from "../../fs-utils.js";
import { parseBoolLike } from "../../bool-like.js";

export const OPENCODE_SDK_PACKAGE = "@opencode/sdk";
/** The version this build of Tomo runs on. Equal to the pin in contrib/opencode-runtime/package.json (tests/opencode-install.test.ts). */
export const OPENCODE_SDK_VERSION = "2.5.1";

const PIN_FILES = ["package.json", "package-lock.json"] as const;
/** Written last, into a tree that npm finished and that was checked: a tree without it is never read as installed. */
const MARKER_FILE = "tomo-install.json";

/** Where the pin files ship, in the package (src/ under tsx, dist/ when built). */
export function opencodeRuntimeSourceDir(): string {
  return join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "contrib", "opencode-runtime");
}

/** Everything of OpenCode's under Tomo's home: the installed packages, its state, and the folders it is pointed at instead of the owner's own. */
export function opencodeDataDir(tomoHome: string): string {
  return join(tomoHome, "data", "opencode");
}

export function opencodeRuntimeDir(tomoHome: string): string {
  return join(opencodeDataDir(tomoHome), "runtime");
}

/**
 * The host's state: `sessions.db` (sessions, and the sign-in, as plain JSON)
 * and its config folder. One definition, so the daemon's host and
 * `tomo login openai` cannot open two different databases.
 */
export function opencodeStateDir(tomoHome: string): string {
  return join(opencodeDataDir(tomoHome), "state");
}

/**
 * The file to `import()` for the SDK in an installed runtime. The package is
 * ESM only (its `exports` has no `require` condition), so `require.resolve`
 * cannot find it; the entry is read from its own package.json.
 */
export function opencodeSdkEntry(runtimeDir: string): string {
  const pkgDir = sdkPackageDir(runtimeDir);
  const pkg = readJson(join(pkgDir, "package.json")) as { exports?: { "."?: { import?: unknown } } } | undefined;
  const entry = pkg?.exports?.["."]?.import;
  if (typeof entry !== "string") throw new Error(`${OPENCODE_SDK_PACKAGE} in ${runtimeDir} has no ESM entry`);
  return join(pkgDir, entry);
}

export type OpencodeRuntimeStatus =
  /** Nothing is installed. */
  | { state: "missing"; dir: string; pinned: string }
  /** The pinned version, from an install that ran to its end. */
  | { state: "installed"; dir: string; pinned: string; version: string }
  /** A finished install of another version: this Tomo will not load it. */
  | { state: "outdated"; dir: string; pinned: string; version: string }
  /** Something is there that is not a finished install (interrupted, damaged, unreadable). */
  | { state: "broken"; dir: string; pinned: string; detail: string };

export function opencodeRuntimeStatus(tomoHome: string): OpencodeRuntimeStatus {
  const dir = opencodeRuntimeDir(tomoHome);
  const base = { dir, pinned: OPENCODE_SDK_VERSION };
  const broken = (detail: string): OpencodeRuntimeStatus => ({ state: "broken", ...base, detail });
  try {
    // What the install refuses to work in is not an install: a link (or a file) where one of the two folders should be.
    for (const folder of [dirname(dir), dir]) {
      const stat = lstatOrMissing(folder);
      if (stat === undefined) return { state: "missing", ...base };
      if (!stat.isDirectory()) return broken(`${folder} is not a folder`);
    }
    const marker = readJson(join(dir, MARKER_FILE));
    if (marker === undefined) return broken("the install did not finish");
    const version = installedSdkVersion(dir);
    // The marker names what that install put there: a tree changed since is not that install.
    if (field(marker, "version") !== version) return broken("what is installed is not what the install left");
    return version === OPENCODE_SDK_VERSION ? { state: "installed", ...base, version } : { state: "outdated", ...base, version };
  } catch (err) {
    // Unreadable is not "nothing there": say so, and let the owner reinstall.
    return broken(err instanceof Error ? err.message : String(err));
  }
}

/** The version of the SDK in `runtimeDir`, once its package.json and the entry it names are both there. Throws otherwise. */
function installedSdkVersion(runtimeDir: string): string {
  // The loader imports from here: a link would make it some other tree.
  const modules = lstatOrMissing(join(runtimeDir, "node_modules"));
  if (modules !== undefined && !modules.isDirectory()) throw new Error("node_modules is not a folder");
  const pkg = readJson(join(sdkPackageDir(runtimeDir), "package.json"));
  if (pkg === undefined) throw new Error(`${OPENCODE_SDK_PACKAGE} is not in it`);
  const version = field(pkg, "version");
  if (typeof version !== "string" || version === "") throw new Error(`${OPENCODE_SDK_PACKAGE} has no version`);
  if (!lstatOrMissing(opencodeSdkEntry(runtimeDir))?.isFile()) throw new Error(`${OPENCODE_SDK_PACKAGE} has no entry file`);
  return version;
}

/** How a program ended: its exit code, or the signal that stopped it, or why it never started. */
export interface RunResult { code: number | null; signal?: string | null; error?: string }

export interface InstallOpencodeRuntimeDeps {
  /** Run a program in `cwd` to its end. */
  run: (command: string, args: string[], cwd: string) => Promise<RunResult>;
  /** Install again even when the pinned version is already installed. */
  force?: boolean;
  /** The folder holding the pin files; the package's own by default. */
  sourceDir?: string;
}

export const OPENCODE_INSTALL_ARGS = ["ci", "--omit=dev", "--ignore-scripts", "--no-audit", "--no-fund"] as const;

/**
 * Install the pinned runtime. `changed: false` when it was already installed
 * and `force` is not set. Throws when the pin files are not the ones this
 * build expects, when npm fails, or when what npm installed is not the pinned
 * version; whatever was installed before is then still there, untouched.
 */
export async function installOpencodeRuntime(tomoHome: string, deps: InstallOpencodeRuntimeDeps): Promise<{ status: OpencodeRuntimeStatus; changed: boolean }> {
  const sourceDir = deps.sourceDir ?? opencodeRuntimeSourceDir();
  const pin = pinnedVersionIn(sourceDir);
  if (pin !== OPENCODE_SDK_VERSION) {
    throw new Error(`${join(sourceDir, "package.json")} pins ${OPENCODE_SDK_PACKAGE} to ${pin ?? "nothing"}, and this Tomo needs exactly ${OPENCODE_SDK_VERSION}`);
  }
  const dir = opencodeRuntimeDir(tomoHome);
  // Before anything is made under data/: a restore that is running may be about to swap it.
  return withOpencodeLock(tomoHome, async () => {
  refuseDuringRestore(tomoHome);
  // 0700 from data/opencode down: the folder beside this one will hold the runtime's sessions and sign-in.
  ownFolder(dirname(dir));
  return withRuntimeLock(dir, async () => {
    // A run that was killed between the two renames of the swap left the install it was replacing aside: put it back.
    const staging = `${dir}.staging`;
    const old = `${dir}.old`;
    if (lstatOrMissing(dir) === undefined && lstatOrMissing(old)?.isDirectory()) renameSync(old, dir);
    // Whatever else an earlier run left under those two names goes, also when there is nothing to install.
    removeWithoutFollowing(staging);
    if (lstatOrMissing(dir) !== undefined) removeWithoutFollowing(old);
    const before = opencodeRuntimeStatus(tomoHome);
    if (before.state === "installed" && !deps.force) return { status: before, changed: false };
    // Something there may be what a running daemon loaded: replaced only while none runs.
    const daemonOut = lstatOrMissing(dir) === undefined ? undefined : lockOutDaemon(tomoHome);

    try {
      await stageAndSwap(dir, sourceDir, deps.run);
    } finally {
      daemonOut?.release();
    }
    return { status: opencodeRuntimeStatus(tomoHome), changed: true };
  });
  });
}

/** npm ci in a fresh staging folder beside `dir`, checked, then swapped into place; what was there is put back on failure. */
async function stageAndSwap(dir: string, sourceDir: string, run: InstallOpencodeRuntimeDeps["run"]): Promise<void> {
  const staging = `${dir}.staging`;
  const old = `${dir}.old`;
  // A staging folder of our own making: the plain mkdir fails if something is there after all.
  mkdirSync(staging, { mode: 0o700 });
  try {
    for (const file of PIN_FILES) copyFileSync(join(sourceDir, file), join(staging, file));
    const ran = await run("npm", [...OPENCODE_INSTALL_ARGS], staging);
    if (ran.error !== undefined) throw new Error(`npm did not start (${ran.error}); is it on the PATH?`);
    if (ran.code === null) throw new Error(`npm was stopped${ran.signal ? ` by ${ran.signal}` : ""} before it finished`);
    if (ran.code !== 0) throw new Error(`npm ci failed (exit ${ran.code})`);

    let version: string;
    try {
      version = installedSdkVersion(staging);
    } catch (err) {
      throw new Error(`npm finished, but what it installed is not usable: ${err instanceof Error ? err.message : String(err)}`, { cause: err });
    }
    if (version !== OPENCODE_SDK_VERSION) {
      throw new Error(`npm finished, but it installed ${OPENCODE_SDK_PACKAGE} ${version}, not ${OPENCODE_SDK_VERSION}`);
    }
    writeFileSync(join(staging, MARKER_FILE), `${JSON.stringify({ version })}\n`, { mode: 0o600 });

    // Swap: what was there (a folder, or a link, moved as the link it is) steps aside, then goes.
    removeWithoutFollowing(old);
    const hadOld = lstatOrMissing(dir) !== undefined;
    if (hadOld) renameSync(dir, old);
    try {
      renameSync(staging, dir);
    } catch (err) {
      if (hadOld) renameSync(old, dir);
      throw err;
    }
    removeWithoutFollowing(old);
  } finally {
    // Gone already after a swap; after a failure, not left for the next run to trip on.
    removeWithoutFollowing(staging);
  }
}

/**
 * Refuse while a `tomo backup restore` runs on this home. A restore takes
 * OpenCode's lock only when this home has something of OpenCode's
 * (`data/opencode`, or `opencode.lock` itself), so that an install without
 * the runtime gets nothing OpenCode-related from a restore; this check is
 * what keeps a first install out of a restore that did not take it.
 *
 * Why neither can miss the other: a restore takes `restore.lock` first and
 * looks for `data/opencode` and `opencode.lock` after; an install creates
 * `opencode.lock` (by taking it) first and looks at `restore.lock` after
 * (here). Whichever of the two looks second sees what the other made first:
 * if the restore looks after the install took its lock, it finds
 * `opencode.lock`, takes it, and is refused while the install holds it; if
 * it looked before, its `restore.lock` was already there when the install
 * looks, and the install is refused.
 */
function refuseDuringRestore(tomoHome: string): void {
  let pid: number | null;
  try {
    pid = liveRestorePid(tomoHome);
  } catch (err) {
    // Not knowing is not "no restore": refused, with the file to look at.
    throw new Error(`cannot tell whether \`tomo backup restore\` is running: ${err instanceof Error ? err.message : String(err)}. If no restore is running, remove ${restoreLockPath(tomoHome)} and run this again`, { cause: err });
  }
  if (pid !== null) {
    throw new Error(`\`tomo backup restore\` is running (pid ${pid}) and may be about to swap data/. Let it finish and run this again (if no restore is running, remove ${restoreLockPath(tomoHome)})`);
  }
}

/**
 * Delete the installed packages. Only `runtime/`: what the runtime wrote
 * beside it (sessions, a sign-in) is not this command's to delete. True when
 * something was there.
 */
export async function removeOpencodeRuntime(tomoHome: string): Promise<boolean> {
  const dir = opencodeRuntimeDir(tomoHome);
  // The same refusal as the install: through a link, the delete would land wherever it points.
  if (lstatOrMissing(dirname(dir))?.isSymbolicLink()) throw new Error(`${dirname(dir)} is a link; remove ${dir} by hand`);
  // No data/opencode at all: nothing was ever installed, and the lock file is not created for the asking.
  if (lstatOrMissing(dirname(dir)) === undefined) return false;
  return withOpencodeLock(tomoHome, () => withRuntimeLock(dir, async () => {
    const paths = [dir, `${dir}.staging`, `${dir}.old`];
    const existed = paths.some((path) => lstatOrMissing(path) !== undefined);
    if (!existed) return false;
    const daemonOut = lockOutDaemon(tomoHome);
    try {
      for (const path of paths) removeWithoutFollowing(path);
    } finally {
      daemonOut.release();
    }
    return true;
  }));
}

/**
 * The lock a running daemon holds for its whole life (`tomo.lock`,
 * db/lock.ts), taken before an installed runtime is replaced or deleted. A
 * daemon with OpenCode on imports the runtime from its folder at start and
 * reads more of it later: swapped or deleted under it, those files are gone.
 * Never waited for: a running daemon is a refusal, and one launchd starts
 * meanwhile waits for it. A first install takes nothing: no daemon can have
 * loaded a runtime that was not there.
 */
function lockOutDaemon(tomoHome: string): MaintenanceLock {
  const path = maintenanceLockPath(tomoHome);
  const lock = acquireMaintenanceLock(path);
  if (!lock) throw new Error(`Tomo is running, or a maintenance command is (${path} is locked), and a running Tomo may have the OpenCode runtime loaded. Stop Tomo first (\`tomo stop\`), run this again, then start it`);
  return lock;
}

/** Delete what is at `path` itself: a link is unlinked, never followed; only a real folder is emptied (and links inside it are unlinked the same way). */
function removeWithoutFollowing(path: string): void {
  const stat = lstatOrMissing(path);
  if (stat === undefined) return;
  if (stat.isDirectory()) rmSync(path, { recursive: true, force: true });
  else unlinkSync(path);
}

/**
 * The lock of whoever has `data/opencode` open or is changing it: a host
 * running from it (`tomo login openai`),
 * `tomo runtime install | remove`, and `tomo backup restore` from before its
 * prompt to its end. One file, `opencode.lock`, in the Tomo home itself and
 * not under `data/`: a restore swaps the whole of `data/`, and a lock file in
 * there would be swapped out from under its holder (the same reason
 * `tomo.lock` is where it is, db/lock.ts).
 *
 * Never waited for: a busy lock is a refusal, so no two holders can wait on
 * each other whatever else they hold. It dies with its process (a killed
 * holder leaves the empty file, unlocked). When a restore takes it, and how
 * an install keeps out of one that did not: `refuseDuringRestore`.
 */
export const OPENCODE_LOCK_FILENAME = "opencode.lock";

export function opencodeLockPath(tomoHome: string): string {
  return join(tomoHome, OPENCODE_LOCK_FILENAME);
}

/** Take the lock; null when another process holds it. A link or a folder under its name is refused, not followed. */
export function acquireOpencodeLock(tomoHome: string): MaintenanceLock | null {
  const path = opencodeLockPath(tomoHome);
  const there = lstatOrMissing(path);
  if (there !== undefined && !there.isFile()) throw new Error(`${path} is not a plain file; move it away and try again`);
  return acquireMaintenanceLock(path);
}

/** What a command says when the lock is taken. */
export function opencodeLockBusyMessage(tomoHome: string): string {
  return `the OpenCode runtime is in use: another \`tomo runtime\` command, a ChatGPT sign-in (\`tomo login openai\`) or \`tomo backup restore\` is working on it (${opencodeLockPath(tomoHome)} is locked). Let it finish and run this again`;
}

/**
 * Whether a ChatGPT sign-in may be what a starting daemon is waiting behind:
 * this install has the runtime's folder, and some process holds the lock
 * right now. Looks only: nothing is created. With no runtime it is false
 * whoever holds the lock, and anything it cannot tell is false too: it only
 * words a message.
 */
export function opencodeSignInMayBeOpen(tomoHome: string): boolean {
  try {
    if (lstatOrMissing(opencodeRuntimeDir(tomoHome)) === undefined) return false;
    if (!lstatOrMissing(opencodeLockPath(tomoHome))?.isFile()) return false;
    const lock = acquireMaintenanceLock(opencodeLockPath(tomoHome));
    lock?.release();
    return lock === null;
  } catch {
    return false;
  }
}

/** Run `fn` holding {@link acquireOpencodeLock}, or refuse. */
async function withOpencodeLock<T>(tomoHome: string, fn: () => Promise<T>): Promise<T> {
  const lock = acquireOpencodeLock(tomoHome);
  if (!lock) throw new Error(opencodeLockBusyMessage(tomoHome));
  try {
    return await fn();
  } finally {
    lock.release();
  }
}

/** One install or remove at a time. The lock dies with its process, so a killed install leaves nothing to clear. */
async function withRuntimeLock<T>(dir: string, fn: () => Promise<T>): Promise<T> {
  const lockPath = join(dirname(dir), "runtime.lock");
  // The lock is opened as a file of ours: a link there would be followed, and created or locked wherever it points.
  const there = lstatOrMissing(lockPath);
  if (there !== undefined && !there.isFile()) throw new Error(`${lockPath} is not a plain file; move it away and try again`);
  const lock = acquireMaintenanceLock(lockPath);
  if (!lock) throw new Error(`another \`tomo runtime\` command is working on ${dir} (${lockPath} is locked)`);
  try {
    return await fn();
  } finally {
    lock.release();
  }
}

/** Make `path` a real folder only its owner can enter. A link there is refused: `chmod` and the copies would land wherever it points. */
function ownFolder(path: string): void {
  const stat = lstatOrMissing(path);
  if (stat === undefined) mkdirSync(path, { recursive: true, mode: 0o700 });
  else if (!stat.isDirectory()) throw new Error(`${path} is not a folder${stat.isSymbolicLink() ? " (it is a link)" : ""}; move it away and run the install again`);
  chmodSync(path, 0o700);
}

/**
 * Whether the owner turned the OpenCode runtime on, read from config.json as
 * written, with the reading the daemon's config gives the same value
 * (`parseBoolLike`: `true`, or "yes"/"on"/"true"/"1"). Anything the config
 * would refuse and fall back from is "off", as the default is.
 */
export function opencodeEnabledInRawConfig(raw: unknown): boolean {
  const runtimes = field(raw, "runtimes");
  return parseBoolLike(field(field(runtimes, "opencode"), "enabled")) === true;
}

function field(value: unknown, key: string): unknown {
  return value !== null && typeof value === "object" && !Array.isArray(value) && Object.hasOwn(value, key)
    ? (value as Record<string, unknown>)[key]
    : undefined;
}

function sdkPackageDir(runtimeDir: string): string {
  return join(runtimeDir, "node_modules", ...OPENCODE_SDK_PACKAGE.split("/"));
}

/** The exact version `sourceDir/package.json` depends on, or undefined when it names none (a range is returned as written, and so refused). */
function pinnedVersionIn(sourceDir: string): string | undefined {
  const pkg = readJson(join(sourceDir, "package.json"));
  const version = field(field(pkg, "dependencies"), OPENCODE_SDK_PACKAGE);
  return typeof version === "string" ? version : undefined;
}

/** The parsed file; undefined only when it is not there. */
function readJson(path: string): unknown {
  let text: string;
  try {
    text = readFileSync(path, "utf-8");
  } catch (err) {
    if (isEnoent(err)) return undefined;
    throw err;
  }
  return JSON.parse(text);
}

/** What is at `path`, a link not followed; undefined only when nothing is. */
function lstatOrMissing(path: string): ReturnType<typeof lstatSync> | undefined {
  try {
    return lstatSync(path);
  } catch (err) {
    if (isEnoent(err)) return undefined;
    throw err;
  }
}
