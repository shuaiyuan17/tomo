import { Command } from "commander";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { homedir } from "node:os";
import {
  cpSync,
  accessSync,
  constants as fsConstants,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
} from "node:fs";
import { createInterface } from "node:readline";
import { config, CONFIG_PATH, type DiskGuardConfig } from "../config.js";
import { errorMessage } from "../error-text.js";
import { diskLevel, formatGiB, freeBytesAt } from "../disk-guard.js";
import { restoreWorkspaceFromBackup, workspaceRestoreDest } from "./backup-workspace.js";
import { acquireMaintenanceLock, maintenanceLockBusyMessage, maintenanceLockPath } from "../db/lock.js";
import {
  acquireRestoreLock,
  formatBytes,
  RestoreLockHeldError,
  restoreLegsStaged,
  StagedRestoreError,
  sweepRestoreLeftovers,
  type RestoreLeg,
} from "./backup-restore.js";
import { defaultRuntimePaths } from "../runtime-paths.js";
import { acquireOpencodeLock, opencodeLockBusyMessage, opencodeLockPath, opencodeSignInMayBeOpen } from "../runtime/opencode/install.js";
import { isLiveDbFile, snapshotDb, verifyDbFile } from "../db/backup.js";
import { isRecordedProcessLive, readPidFileRecord } from "./pidfile.js";

const TOMO_HOME = config.tomoHome;
const PID_FILE = defaultRuntimePaths.pidFile;
/** Where backups go when `backup.dir` is not set. */
export function defaultBackupsDir(): string {
  return join(homedir(), "Backups", "tomo");
}

/** A `backup.dir` that cannot be used. Every subcommand refuses on it. */
export class BackupDirError extends Error {}

/**
 * The backups directory: `backup.dir` from config.json when set, otherwise
 * `~/Backups/tomo`. create, list, prune and restore all go through this, so
 * they can never disagree about where the backups are.
 *
 * An unusable setting throws rather than falling back to the default: an
 * invalid `backup.dir`, and also a config.json that could not be read at all
 * (then nobody can say whether `backup.dir` was set). The setting exists to
 * move multi-gigabyte archives off a disk; quietly writing them back onto
 * that disk is the outcome it was set to prevent.
 */
export function resolveBackupsDir(): { dir: string; configured: boolean } {
  const backup = config.backup;
  if (backup?.error) {
    throw new BackupDirError(
      `Cannot tell where backups go (backup.dir in ${CONFIG_PATH}): ${backup.error}.\n`
      + `Fix it (backup.dir must be an absolute or ~/ path), or remove backup.dir to use the default ${defaultBackupsDir()}.`,
    );
  }
  if (backup?.dir) return { dir: resolve(backup.dir), configured: true };
  return { dir: defaultBackupsDir(), configured: false };
}

/**
 * Check a CONFIGURED backups directory before any subcommand uses it. The
 * default directory is not checked and keeps its old behaviour (created on
 * demand by `create`).
 *
 * - It must already EXIST, and is never created. When the disk it lives on
 *   is not mounted, its parent can still exist, or be creatable, on the
 *   system disk, and `mkdir -p` would put the whole backup exactly where the
 *   setting was meant to keep it off. Making the directory once by hand is
 *   the price of that guarantee.
 * - It must NOT BE A MOUNT POINT itself. An unmounted disk can leave an empty
 *   directory at its mount point on the system disk, indistinguishable from
 *   the real thing by any check made then. A folder INSIDE the disk simply
 *   vanishes with it, which the existence check above catches.
 * - It must not sit inside anything a backup copies or a restore replaces,
 *   or a backup would copy itself and a restore would delete its own source.
 * - For `create`, it must be writable.
 */
export function assertUsableBackupsDir(
  dir: string,
  sources: readonly string[],
  opts: { write: boolean },
): void {
  const fix = `Mount the disk or create the directory, or change backup.dir in ${CONFIG_PATH} `
    + `(remove it to use the default ${defaultBackupsDir()}).`;
  for (const src of sources) {
    // Lexically AND on real paths: either side may sit behind a symlink.
    if (isInsideDir(dir, src) || isInsideDir(realOrSelf(dir), realOrSelf(src))) {
      throw new BackupDirError(
        `Backup directory ${dir} is inside ${src}, which backups copy and restores replace. Change backup.dir in ${CONFIG_PATH}.`,
      );
    }
  }
  let st;
  try {
    st = statSync(dir);
  } catch {
    throw new BackupDirError(`Backup directory ${dir} does not exist (is its disk mounted?). ${fix}`);
  }
  if (!st.isDirectory()) {
    throw new BackupDirError(`Backup directory ${dir} is not a directory. ${fix}`);
  }
  const real = realOrSelf(dir);
  const parent = dirname(real);
  if (parent !== real) {
    let parentDev: number | null = null;
    try {
      parentDev = statSync(parent).dev;
    } catch {
      // Unreadable parent: nothing to compare, the other checks still apply.
    }
    if (parentDev !== null && parentDev !== st.dev) {
      throw new BackupDirError(
        `Backup directory ${dir} is the mount point of a disk. Point backup.dir at a folder inside it `
        + `(e.g. ${join(dir, "backups")}), so that an unmounted disk shows up as a missing folder `
        + `instead of an empty one on the system disk. Change backup.dir in ${CONFIG_PATH}.`,
      );
    }
  }
  if (opts.write) {
    try {
      accessSync(dir, fsConstants.W_OK | fsConstants.X_OK);
    } catch {
      throw new BackupDirError(`Backup directory ${dir} is not writable. ${fix}`);
    }
  }
}

function realOrSelf(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

/** Everything a backup copies from or a restore writes to. */
function liveTrees(): string[] {
  return [TOMO_HOME, config.workspaceDir, config.sdkSessionsDir, config.sessionsDir, externalSessionsDir()]
    .filter((p): p is string => typeof p === "string" && p !== "");
}

/**
 * Resolve the backups directory and, when it is configured, check it; or
 * print why not and exit non-zero.
 */
function backupsDirOrExit(action: string, opts: { write: boolean }): { dir: string; configured: boolean } | null {
  try {
    const target = resolveBackupsDir();
    if (target.configured) assertUsableBackupsDir(target.dir, liveTrees(), opts);
    return target;
  } catch (err) {
    if (!(err instanceof BackupDirError)) throw err;
    console.error(`Cannot ${action}: ${err.message}`);
    process.exit(1);
    return null;
  }
}
/**
 * Why a backup into `targetDir` should not run now, or null. Only when the
 * target is on the disk the disk guard watches (config `diskGuard`, by default
 * the one holding ~/.tomo) and that disk is under `lowFreeGB`: a multi-gigabyte
 * copy is the last thing a nearly full disk needs. A backup onto another disk
 * (an external drive) is never refused, however full the system disk is.
 */
export function backupDiskRefusal(input: {
  targetDir: string;
  guard: Pick<DiskGuardConfig, "enabled" | "lowFreeGB" | "criticalFreeGB" | "path">;
  tomoHome: string;
  deviceOf?: (path: string) => string | null;
  freeAt?: (path: string) => number | null;
}): string | null {
  const { guard } = input;
  if (!guard.enabled) return null;
  const deviceOf = input.deviceOf ?? deviceOfNearest;
  const freeAt = input.freeAt ?? ((p: string) => freeBytesAt(p));
  const watched = guard.path ?? input.tomoHome;
  const targetDevice = deviceOf(input.targetDir);
  if (targetDevice === null || targetDevice !== deviceOf(watched)) return null;
  const free = freeAt(input.targetDir);
  if (free === null || diskLevel(free, guard) === "ok") return null;
  return `only ${formatGiB(free)} GB free on the disk holding ${input.targetDir} (the low-space line is ${guard.lowFreeGB} GB, config diskGuard.lowFreeGB). Free some space, or run \`tomo backup create --force\` to back up anyway.`;
}

function deviceOfNearest(path: string): string | null {
  let p = resolve(path);
  for (;;) {
    try { return String(statSync(p).dev); } catch {
      const parent = dirname(p);
      if (parent === p) return null;
      p = parent;
    }
  }
}

// Local backups are one leg of three (local / iCloud / R2), and each one is a
// full copy — they do not dedupe. A daily archive grew from 1.7 GB to 2.8 GB
// over two weeks, so 14 days was holding 32 GB on a disk that was down to 21 GB
// free. Seven days of local history plus the other two legs is the trade we
// picked (2026-08-16). Override with TOMO_BACKUP_RETENTION_DAYS.
export const DEFAULT_RETENTION_DAYS = 7;
/** Ten years. Past this a value is a typo or a units mix-up, not a policy. */
export const MAX_RETENTION_DAYS = 3650;

/**
 * Resolve the retention window from `TOMO_BACKUP_RETENTION_DAYS`.
 *
 * This used to be a bare `Number(env ?? 7)`, which failed in both directions
 * and silently. `"7d"` — a plausible typo in a shell profile or a launchd
 * `EnvironmentVariables` block — is `NaN`, so `Date.now() - NaN` is `NaN`,
 * every `date < NaN` is false, and pruning stops entirely with no "Pruned N"
 * line to notice: exactly the unbounded growth this file's comment above was
 * written about. `0` (or a negative) puts the cutoff at or after now, so the
 * backup that was just created is itself deleted, along with every other one,
 * and the command then prints `Backup complete: 0 B` because the size is read
 * after the prune.
 *
 * Anything not a finite value in [1, MAX_RETENTION_DAYS] falls back to the
 * default and says so — including an empty string, which is how a shell
 * profile most often 'unsets' a variable.
 */
export function resolveRetentionDays(raw: string | undefined): number {
  if (raw === undefined) return DEFAULT_RETENTION_DAYS;
  const parsed = Number(raw);
  // An UPPER bound as well as a lower one. A retention of a million days is
  // not a policy, it is a typo or a units mix-up (milliseconds, seconds), and
  // it disables pruning exactly as thoroughly as NaN did — silently, and with
  // the same unbounded-growth consequence the comment above describes. Ten
  // years is far past any plausible intent.
  if (raw.trim() === "" || !Number.isFinite(parsed) || parsed < 1 || parsed > MAX_RETENTION_DAYS) {
    console.warn(
      `Ignoring TOMO_BACKUP_RETENTION_DAYS=${JSON.stringify(raw)} `
      + `(expected a number of days between 1 and ${MAX_RETENTION_DAYS}); using ${DEFAULT_RETENTION_DAYS}.`,
    );
    return DEFAULT_RETENTION_DAYS;
  }
  return parsed;
}

const RETENTION_DAYS = resolveRetentionDays(process.env.TOMO_BACKUP_RETENTION_DAYS);

function timestamp(): string {
  const now = new Date();
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}_${pad(now.getHours())}${pad(now.getMinutes())}`;
}

/** True when `child` is `parent` or sits under it. Both resolved first. */
function isInsideDir(child: string, parent: string): boolean {
  const rel = relative(resolve(parent), resolve(child));
  // `..` as a path COMPONENT, not as a prefix: `..backups` is a child.
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

/**
 * The session registry and transcripts, WHEN they are not already inside
 * `~/.tomo/data`.
 *
 * `runtime-paths.ts` lets `SESSIONS_DIR` move them anywhere — onto a bigger
 * disk, out of a synced folder — and the backup copied `TOMO_HOME/data` and
 * nothing else. So on an overridden install the command printed "Backup
 * complete" over an archive containing zero transcripts and no session
 * registry, and a restore from it came back with no conversation history at
 * all. The failure was silent in both directions, which is the worst shape a
 * backup bug can have.
 *
 * Returns null on a default install, where `data/` already carries them and a
 * second leg would only duplicate the copy.
 */
function externalSessionsDir(): string | null {
  const sessionsDir = config.sessionsDir;
  if (!sessionsDir) return null;
  return isInsideDir(sessionsDir, join(TOMO_HOME, "data")) ? null : resolve(sessionsDir);
}

/**
 * Filter for the workspace leg. Skips `.claude/` (its skills are copied
 * separately) and the workspace's top-level `tmp/`, which the harness reserves
 * for downloads and generated scratch files. Agents park build output and
 * worktrees there; one night it doubled a backup from 3.9 GB to 7.5 GB and
 * nearly filled the disk. Only the top-level `tmp` is skipped — a `tmp`
 * folder deeper in the tree is ordinary content.
 */
export function workspaceBackupFilter(workspaceSrc: string): (src: string) => boolean {
  return (src) => {
    if (src.includes(`${sep}.claude${sep}`) || src.endsWith(`${sep}.claude`)) return false;
    // Compared case-insensitively: on the default case-insensitive APFS an
    // existing `TMP/` *is* the scratch directory, and cpSync reports its
    // on-disk spelling.
    const top = relative(workspaceSrc, src).split(sep)[0];
    return top.toLowerCase() !== "tmp";
  };
}

/**
 * False for entries a backup cannot copy: Unix sockets, FIFOs and device
 * nodes. Node's `cpSync` has no branch for them and throws
 * `ERR_INTERNAL_ASSERTION` ("Unreachable code"), which aborted the whole
 * backup and left a `<stamp>.tmp` directory behind. A long-running helper
 * that listens on a socket inside the workspace was enough to trigger it.
 * They carry no data, so skipping them loses nothing.
 */
export function isCopyableEntry(src: string): boolean {
  let st;
  try {
    st = lstatSync(src);
  } catch {
    // Vanished between readdir and copy: let cpSync report it as before.
    return true;
  }
  return !(st.isSocket() || st.isFIFO() || st.isCharacterDevice() || st.isBlockDevice());
}

/**
 * OpenCode's folder under `data/` (`opencodeDataDir`): the installed runtime
 * (360 MB that `tomo runtime install opencode` puts back) and its state, which
 * holds the ChatGPT sign-in as plain JSON. Neither belongs in a backup folder:
 * a backup leaves the whole folder out, and a restore keeps the one that is
 * there ({@link keepOpencodeData}).
 */
const OPENCODE_DATA = "opencode";

/** Whether `src` is OpenCode's folder under `dataSrc`, or something in it. */
export function isOpencodeData(src: string, dataSrc: string): boolean {
  return relative(dataSrc, src).split(sep)[0] === OPENCODE_DATA;
}

/**
 * `data/acp`: each Antigravity task's own directory (src/agent/acp/antigravity.ts),
 * made again at its next start. What is lost with it is that CLI's side of the
 * conversation: the task then goes on from its brief and record.
 */
function isAcpData(src: string, dataSrc: string): boolean {
  return relative(dataSrc, src).split(sep)[0] === "acp";
}

/** What of `data/` a backup copies. */
export function dataBackupFilter(dataSrc: string, dbPath: string): (src: string) => boolean {
  return (src) => !isLiveDbFile(src, dbPath) && !isOpencodeData(src, dataSrc) && !isAcpData(src, dataSrc);
}

/**
 * Whether `tomoHome` has anything of OpenCode's: `data/opencode` (a folder, a
 * link, anything) or `opencode.lock`. Only "not there" is no; a path that
 * cannot be looked at counts as there, so the restore takes the lock.
 */
export function hasOpencode(tomoHome: string): boolean {
  return [join(tomoHome, "data", OPENCODE_DATA), opencodeLockPath(tomoHome)].some((path) => {
    try {
      lstatSync(path);
      return true;
    } catch (err) {
      return (err as NodeJS.ErrnoException).code !== "ENOENT";
    }
  });
}

/** Whether a backup's `data/` holds `opencode` (anything under that name). One that cannot be looked at counts as there, so it is left out. */
export function backupHasOpencode(backupData: string): boolean {
  try {
    lstatSync(join(backupData, OPENCODE_DATA));
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code !== "ENOENT";
  }
}

/** What {@link keepOpencodeData} did, for the restore to say. */
export interface KeptOpencodeData {
  /** What of the live `data/opencode` is in the staged tree: the folder, the link it was, or nothing (there was none). */
  kept: "folder" | "link" | "none";
  /** The backup held a `data/opencode` of its own, which was not restored. */
  droppedBackupCopy: boolean;
}

/**
 * Make a staged `data/` hold the live `data/opencode`, so that swapping the
 * staged tree in does not delete the runtime and the sign-in. A copy the
 * backup itself holds (hand-made, or from before the folder was left out) is
 * dropped: the sign-in's token rotates, so an older copy is a dead one, and
 * restoring it would sign the owner out or bring back a sign-in they removed.
 * A live `data/opencode` that is a link stays the link it is: it is made
 * again in the staged tree, and never followed. Throws, before anything live
 * moves, when the live folder cannot be looked at.
 */
export function keepOpencodeData(liveData: string, stagedData: string, backupData?: string): KeptOpencodeData {
  const live = join(liveData, OPENCODE_DATA);
  const staged = join(stagedData, OPENCODE_DATA);
  let st;
  let target: string | null = null;
  try {
    st = lstatSync(live);
    if (st.isSymbolicLink()) target = readlinkSync(live);
  } catch (err) {
    // Only "not there" is "nothing to keep": anything else and the swap could delete what was not seen.
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw new Error(`cannot look at ${live}: ${(err as Error).message}`, { cause: err });
    st = null;
  }
  // The restore does not stage the backup's copy at all (`leaveOut`): whether there was one is read in the backup.
  const there = (path: string): boolean => {
    try {
      lstatSync(path);
      return true;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw new Error(`cannot look at ${path}: ${(err as Error).message}`, { cause: err });
      return false;
    }
  };
  const droppedBackupCopy = there(staged) || (backupData !== undefined && there(join(backupData, OPENCODE_DATA)));
  // Removed as what it is: a link is unlinked, never followed.
  rmSync(staged, { recursive: true, force: true });
  if (st === null) return { kept: "none", droppedBackupCopy };
  if (target !== null) {
    symlinkSync(target, staged);
    return { kept: "link", droppedBackupCopy };
  }
  if (!st.isDirectory()) throw new Error(`${live} is neither a folder nor a link; move it away and restore again`);
  // Links inside (node_modules/.bin) are copied as the links they are.
  cpSync(live, staged, { recursive: true, verbatimSymlinks: true, filter: isCopyableEntry });
  return { kept: "folder", droppedBackupCopy };
}

/** What a restore says about `data/opencode`, which is never restored from a backup. Nothing when neither side has one. */
export function opencodeRestoreLines(result: KeptOpencodeData): string[] {
  const lines: string[] = [];
  if (result.kept === "folder") lines.push("  [ok] data/opencode/ (kept as it is: not part of a backup)");
  if (result.kept === "link") lines.push("  [ok] data/opencode (a link; kept as the link it is: not part of a backup)");
  if (result.droppedBackupCopy) {
    lines.push(result.kept === "none"
      ? "  [--] data/opencode/ in this backup was NOT restored (a backed-up ChatGPT sign-in is out of date). Run `tomo runtime install opencode` and `tomo login openai` if you use the OpenCode runtime."
      : "  [--] data/opencode/ in this backup was NOT restored: the runtime and sign-in on this machine stay.");
  }
  return lines;
}

export function copyIfExists(src: string, dest: string, opts?: { filter?: (src: string, dest: string) => boolean }): boolean {
  if (!existsSync(src)) return false;
  mkdirSync(dest, { recursive: true });
  const userFilter = opts?.filter;
  cpSync(src, dest, {
    recursive: true,
    filter: (s, d) => isCopyableEntry(s) && (userFilter ? userFilter(s, d) : true),
  });
  return true;
}

function dirSize(dir: string): number {
  if (!existsSync(dir)) return 0;
  let total = 0;
  const entries = readdirSync(dir, { withFileTypes: true });
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      total += dirSize(full);
    } else {
      try {
        total += statSync(full).size;
      } catch {
        // skip unreadable
      }
    }
  }
  return total;
}

/**
 * The only shape a backup directory name may have: `YYYY-MM-DD_HHMM`, as
 * produced by `timestamp()`.
 *
 * `listBackups` has always filtered on this, but `tomo backup restore <date>`
 * joined its argument onto the backups directory unchecked — so `restore ../../..` named
 * an arbitrary directory, which the restore then treats as a backup: it
 * `rmSync`s the live `~/.tomo/data` and `sdk-sessions` and copies whatever it
 * finds (or nothing) over them. Same predicate, both places.
 */
export function isBackupName(name: string): boolean {
  return /^\d{4}-\d{2}-\d{2}_\d{4}$/.test(name);
}

function listBackups(backupsDir: string): { name: string; path: string; date: Date; size: number }[] {
  if (!existsSync(backupsDir)) return [];
  const entries = readdirSync(backupsDir, { withFileTypes: true })
    .filter((e) => e.isDirectory() && isBackupName(e.name))
    .map((e) => {
      const full = join(backupsDir, e.name);
      // Parse date from folder name: YYYY-MM-DD_HHMM
      const [datePart, timePart] = e.name.split("_");
      const [y, m, d] = datePart.split("-").map(Number);
      const hh = Number(timePart.slice(0, 2));
      const mm = Number(timePart.slice(2, 4));
      return {
        name: e.name,
        path: full,
        date: new Date(y, m - 1, d, hh, mm),
        size: dirSize(full),
      };
    })
    .sort((a, b) => b.date.getTime() - a.date.getTime());
  return entries;
}

function pruneOldBackups(backupsDir: string): number {
  const cutoff = Date.now() - RETENTION_DAYS * 86_400_000;
  const backups = listBackups(backupsDir);
  let removed = 0;
  for (const b of backups) {
    if (b.date.getTime() < cutoff) {
      rmSync(b.path, { recursive: true, force: true });
      removed++;
    }
  }
  return removed;
}

/** Staging directories this old belong to a backup that was killed, not one still copying. */
const STALE_STAGING_MS = 48 * 60 * 60 * 1000;

/**
 * Remove the `<stamp>.tmp` directories of backups that were killed midway
 * (each can be as big as a backup, and the retention prune does not see them).
 * Best effort: a leftover that cannot be removed does not stop the new backup.
 */
function removeStaleStaging(backupsDir: string): void {
  if (!existsSync(backupsDir)) return;
  for (const entry of readdirSync(backupsDir, { withFileTypes: true })) {
    if (!entry.isDirectory() || !entry.name.endsWith(".tmp") || !isBackupName(entry.name.slice(0, -4))) continue;
    const path = join(backupsDir, entry.name);
    try {
      if (Date.now() - statSync(path).mtimeMs < STALE_STAGING_MS) continue;
      rmSync(path, { recursive: true, force: true });
      console.log(`Removed an unfinished backup: ${entry.name}`);
    } catch (err) {
      console.error(`Could not remove the unfinished backup ${path}: ${errorMessage(err)}`);
    }
  }
}

/**
 * Where `confirm()` draws its prompt.
 *
 * `rl.question` echoes the prompt to the interface's `output` stream, and the
 * restore tests drive the real command through commander with only
 * `process.stdin` faked — so every one of them printed a stray
 * "Proceed? [y/N] " into the middle of `npm test`'s output, 15 in all, with
 * nothing to say which test it came from. `process.stdin` is read at call
 * time (the tests swap it with `Object.defineProperty`), but the output side
 * has no such seam, and the tests cannot pass an argument through commander.
 * Hence a module-level one.
 */
let promptOutput: NodeJS.WritableStream = process.stdout;

/** Redirect the confirmation prompt; returns the previous stream so a caller
 *  can put it back. Exists for the tests — nothing in the CLI moves it. */
export function setPromptOutput(stream: NodeJS.WritableStream): NodeJS.WritableStream {
  const previous = promptOutput;
  promptOutput = stream;
  return previous;
}

async function confirm(prompt: string): Promise<boolean> {
  const rl = createInterface({ input: process.stdin, output: promptOutput });
  return new Promise((resolve) => {
    rl.question(`${prompt} [y/N] `, (answer) => {
      rl.close();
      resolve(answer.trim().toLowerCase() === "y");
    });
  });
}

/**
 * A backup directory that passed validation, identified by BOTH its canonical
 * path and its filesystem identity.
 *
 * The path alone is not an identity. `realpathSync` answers "what does this
 * name point at right now", so a directory renamed away and replaced by
 * another ordinary directory at the same pathname resolves to the identical
 * string. `dev`+`ino` is what distinguishes the two.
 */
export interface ResolvedBackup {
  /** Canonical path, symlinks resolved. */
  path: string;
  /** Device id — an inode number is only unique within its filesystem. */
  dev: number;
  /** Inode number, captured at validation time. */
  ino: number;
}

/**
 * Resolve `date` to the directory `restore` may read, or null to refuse.
 *
 * Restore is the most destructive command here: for each of four components it
 * `rmSync`s the live tree and copies the backup's over it. So the argument has
 * to survive four separate questions, not one.
 *
 * 1. SHAPE. `YYYY-MM-DD_HHMM`, the same predicate `listBackups` applies. Alone
 *    this stops `restore ../../..`.
 * 2. KIND. `lstatSync`, NOT `statSync` or `existsSync`, both of which follow
 *    the link and answer about the target. A symlink at
 *    `~/Backups/tomo/2026-08-30_0142` pointing anywhere passes a shape check
 *    and an existence check while being a redirect, so the entry must be a
 *    real directory.
 * 3. CONTAINMENT, ON REAL PATHS. `realpathSync` both sides and require the
 *    candidate to sit directly inside the backups root. Lexical containment is
 *    not enough once any ancestor can be a link, and the root itself is under
 *    `homedir()`, which is a symlink on plenty of setups.
 * 4. IDENTITY. `dev`+`ino` from the same `lstat` that answered (2), so the
 *    caller can prove later that it is still looking at the same directory
 *    and not a replacement wearing its name.
 */
export function resolveBackupPath(date: string, backupsDir: string): ResolvedBackup | null {
  if (!isBackupName(date)) return null;
  const candidate = join(backupsDir, date);
  try {
    // Refuses a symlink, a file, a socket — anything that is not a directory
    // in its own right. The same stat supplies the identity below, so the
    // kind and the identity describe ONE entry, not two observations that a
    // swap could straddle. What this does not do is pin the entry: the
    // `realpathSync` that follows is a separate syscall, and a directory
    // renamed in between yields A's identity with B at the path. Node's `fs`
    // has no `openat`, so no sequence of pathname syscalls can close that;
    // it is the same residual as content changing under the copy itself.
    const entry = lstatSync(candidate);
    if (!entry.isDirectory()) return null;
    const realRoot = realpathSync(backupsDir);
    const realCandidate = realpathSync(candidate);
    // Directly inside, not merely underneath: a backup is always one level
    // down, so there is nothing to gain from accepting deeper paths.
    if (realCandidate !== join(realRoot, date)) return null;
    return { path: realCandidate, dev: entry.dev, ino: entry.ino };
  } catch {
    // Missing, unreadable, or a broken link — all equally not restorable.
    return null;
  }
}

/**
 * The top-level entries `restore` copies. Checked as a set before any of them
 * is acted on, so an aborted restore has not already half-overwritten.
 */
const RESTORE_LEGS = ["config.json", "workspace", "data", "sessions", "sdk-sessions"] as const;

/** Same directory, not merely the same name. */
function sameBackup(a: ResolvedBackup, b: ResolvedBackup | null): boolean {
  return b !== null && a.path === b.path && a.dev === b.dev && a.ino === b.ino;
}

export const backupCommand = new Command("backup")
  .description("Backup and restore tomo data");

// Default action: create a backup
backupCommand
  .command("create", { isDefault: true })
  .description("Create a backup of all tomo data")
  .option("--force", "Back up even when the disk it goes to is low on space (config diskGuard)")
  .action((opts: { force?: boolean }) => {
    const target = backupsDirOrExit("create backup", { write: true });
    if (!target) return;
    // Before the free-space check: what they hold may be what is missing.
    removeStaleStaging(target.dir);
    const refusal = opts.force ? null : backupDiskRefusal({ targetDir: target.dir, guard: config.diskGuard, tomoHome: TOMO_HOME });
    if (refusal) {
      console.error(`Backup skipped: ${refusal}`);
      process.exit(1);
      return;
    }
    const backupsDir = target.dir;
    const externalSessions = externalSessionsDir();
    const ts = timestamp();
    // Staged as a sibling, `<stamp>.tmp` next to `<stamp>`, so the final
    // rename never crosses a filesystem wherever the directory lives.
    const dest = join(backupsDir, ts);
    const tmpDest = dest + ".tmp";

    // Clean up any leftover partial backup
    if (existsSync(tmpDest)) {
      rmSync(tmpDest, { recursive: true, force: true });
    }

    // A configured directory was checked above and is never created: a plain
    // mkdir fails if its disk went away since, where a recursive one could
    // rebuild the path on the system disk.
    if (target.configured) mkdirSync(tmpDest);
    else mkdirSync(tmpDest, { recursive: true });

    console.log(`Creating backup: ${dest}\n`);

    try {
      // 1. config.json
      const configSrc = join(TOMO_HOME, "config.json");
      if (existsSync(configSrc)) {
        cpSync(configSrc, join(tmpDest, "config.json"));
        console.log("  [ok] config.json");
      } else {
        console.log("  [--] config.json (not found)");
      }

      // 2. workspace/ (excluding .claude/)
      const workspaceSrc = config.workspaceDir;
      const workspaceDest = join(tmpDest, "workspace");
      if (copyIfExists(workspaceSrc, workspaceDest, { filter: workspaceBackupFilter(workspaceSrc) })) {
        console.log("  [ok] workspace/");
      } else {
        console.log("  [--] workspace/ (not found)");
      }

      // 2b. .claude/skills/ (custom skills — preserve symlinks to avoid bloating backup)
      const skillsSrc = join(workspaceSrc, ".claude", "skills");
      const skillsDest = join(workspaceDest, ".claude", "skills");
      if (existsSync(skillsSrc)) {
        mkdirSync(join(workspaceDest, ".claude"), { recursive: true });
        cpSync(skillsSrc, skillsDest, { recursive: true, dereference: false, filter: isCopyableEntry });
        console.log("  [ok] workspace/.claude/skills/");
      }

      // 3. data/
      const dataSrc = join(TOMO_HOME, "data");
      const dataDest = join(tmpDest, "data");
      // The database is not file-copied (a copy of a live tomo.db and its -wal
      // can be from two different moments): it is skipped here and written as
      // one consistent snapshot below. A failed snapshot fails the backup.
      if (copyIfExists(dataSrc, dataDest, { filter: dataBackupFilter(dataSrc, config.dbPath) })) {
        console.log("  [ok] data/");
        if (existsSync(join(dataSrc, OPENCODE_DATA))) console.log("  [--] data/opencode/ (left out: the OpenCode runtime and its ChatGPT sign-in are not backed up)");
        if (isInsideDir(config.dbPath, dataSrc)) {
          const dbDest = join(dataDest, relative(dataSrc, config.dbPath));
          if (snapshotDb(config.dbPath, dbDest)) console.log(`  [ok] data/${relative(dataSrc, config.dbPath)} (consistent snapshot)`);
        }
      } else {
        console.log("  [--] data/ (not found)");
      }

      // 3b. sessions/ — only when SESSIONS_DIR has moved them out of data/,
      // which the leg above already carries.
      if (externalSessions) {
        if (copyIfExists(externalSessions, join(tmpDest, "sessions"))) {
          console.log("  [ok] sessions/");
        } else {
          console.log("  [--] sessions/ (not found)");
        }
      }

      // 4. SDK session files
      const sdkDir = config.sdkSessionsDir;
      const sdkDest = join(tmpDest, "sdk-sessions");
      if (copyIfExists(sdkDir, sdkDest)) {
        console.log("  [ok] sdk-sessions/");
      } else {
        console.log("  [--] sdk-sessions/ (not found)");
      }

      // Atomically move tmp dir to final destination
      renameSync(tmpDest, dest);
    } catch (err) {
      // A failed copy (a full disk, say) must not keep the space it took.
      try { rmSync(tmpDest, { recursive: true, force: true }); } catch { /* The next backup tries again. */ }
      throw err;
    }

    // Prune old backups
    const pruned = pruneOldBackups(backupsDir);

    const size = dirSize(dest);
    console.log(`\nBackup complete: ${formatBytes(size)}`);
    if (pruned > 0) {
      console.log(`Pruned ${pruned} backup(s) older than ${RETENTION_DAYS} days.`);
    }
  });

backupCommand
  .command("list")
  .description("List existing backups")
  .action(() => {
    const target = backupsDirOrExit("list backups", { write: false });
    if (!target) return;
    const backups = listBackups(target.dir);
    if (backups.length === 0) {
      console.log(`No backups found in ${target.dir}.`);
      return;
    }

    console.log(`Found ${backups.length} backup(s) in ${target.dir}:\n`);
    for (const b of backups) {
      const dateStr = b.date.toLocaleDateString("en-US", {
        weekday: "short",
        year: "numeric",
        month: "short",
        day: "numeric",
        hour: "2-digit",
        minute: "2-digit",
      });
      console.log(`  ${b.name}  ${dateStr}  ${formatBytes(b.size)}`);
    }
  });

function printRecoveryHints(err: StagedRestoreError): void {
  console.error("\nSome components could NOT be rolled back:");
  for (const hint of err.recovery) {
    console.error(`  ${hint.label}: ${hint.dest} now holds ${hint.occupiedBy}.`);
    console.error(`    Your data before this restore is at: ${hint.preRestore}`);
  }
  console.error("\nRecover by moving each path above back over its destination, e.g.");
  const first = err.recovery[0];
  if (first) console.error(`  rm -rf "${first.dest}" && mv "${first.preRestore}" "${first.dest}"`);
}

backupCommand
  .command("restore <date>")
  .description("Restore from a backup (e.g. 2026-04-10_1430)")
  .action(async (date: string) => {
    // Refuse to restore while daemon is running
    if (existsSync(PID_FILE)) {
      // readPidFileRecord + isRecordedProcessLive, not a bare kill(pid, 0):
      // the pid file carries an identity line (so a whole-file Number() is
      // NaN), and a pid inherited by an unrelated process must not block a
      // restore. isPidAlive also treats EPERM as alive, so a daemon owned by
      // another uid is correctly refused instead of silently restored over.
      const record = readPidFileRecord(PID_FILE);
      if (record && isRecordedProcessLive(record)) {
        console.error("Tomo daemon is running. Run `tomo stop` first.");
        process.exit(1);
      }
    }

    const target = backupsDirOrExit("restore", { write: false });
    if (!target) return;
    const backupsDir = target.dir;
    const backup = resolveBackupPath(date, backupsDir);
    if (!backup) {
      console.error(`Not a restorable backup: ${date}`);
      console.error("Expected YYYY-MM-DD_HHMM naming a real directory directly inside " + backupsDir + ".");
      console.error("Run 'tomo backup list' to see available backups.");
      process.exit(1);
      return;
    }

    // ONE RESTORE AT A TIME, and the lock is taken BEFORE the leftover sweep
    // and held across the prompt. The sweep moves a parked copy back when the
    // live path is missing — and for the two renames in the middle of another
    // restore's swap, it is missing. See acquireRestoreLock.
    let releaseRestoreLock: () => void;
    try {
      releaseRestoreLock = acquireRestoreLock(TOMO_HOME);
    } catch (err) {
      if (err instanceof RestoreLockHeldError) {
        console.error(`Cannot restore: ${err.message}.`);
        process.exit(1);
        return;
      }
      throw err;
    }
    // And the lock the daemon holds for its whole life (src/db/lock.ts): a
    // daemon launchd respawns mid-restore waits for this, and then sees the
    // restored tree. The pid check above only gives the friendlier message.
    const maintenanceLock = acquireMaintenanceLock(maintenanceLockPath(TOMO_HOME));
    if (!maintenanceLock) {
      releaseRestoreLock();
      console.error(`Cannot restore: ${maintenanceLockBusyMessage(maintenanceLockPath(TOMO_HOME), opencodeSignInMayBeOpen(TOMO_HOME))}`);
      process.exit(1);
      return;
    }

    // And the lock of whoever has data/opencode open or is changing it
    // (`tomo runtime install | remove`, a ChatGPT sign-in): that folder is
    // copied into the staged data/ below and must not change between here
    // and the swap. Taken only when this home has something of OpenCode's
    // (the folder, as whatever it is, or the lock file itself), so a home
    // without the runtime gets nothing OpenCode-related from a restore. A
    // first install that starts during the prompt below is kept out by the
    // restore lock taken above (refuseDuringRestore, install.ts: why the
    // order holds). The file is in the Tomo home, outside what is swapped.
    // Never waited for.
    let opencodeLock: { release: () => void } | null = null;
    let opencodeBusy: string | null = null;
    try {
      if (hasOpencode(TOMO_HOME)) {
        opencodeLock = acquireOpencodeLock(TOMO_HOME);
        if (!opencodeLock) opencodeBusy = opencodeLockBusyMessage(TOMO_HOME).replace("run this again", "restore again");
      }
    } catch (err) {
      opencodeBusy = errorMessage(err);
    }
    if (opencodeBusy !== null) {
      maintenanceLock.release();
      releaseRestoreLock();
      console.error(`Cannot restore: ${opencodeBusy}.`);
      process.exit(1);
      return;
    }
    const heldOpencodeLock = opencodeLock;

    try {
      console.log(`Restore from: ${backup.path}`);
      console.log("This will overwrite current tomo data.\n");

      const legs: RestoreLeg[] = [];
      const configSrc = join(backup.path, "config.json");
      if (existsSync(configSrc)) {
        legs.push({ label: "config.json", src: configSrc, dest: join(TOMO_HOME, "config.json") });
      }
      const dataSrc = join(backup.path, "data");
      if (existsSync(dataSrc)) {
        legs.push({
          label: "data/",
          src: dataSrc,
          dest: join(TOMO_HOME, "data"),
          // A backup leaves data/opencode out: what is installed and signed in here stays.
          // Never staged from the backup: an older backup's runtime and sign-in database are not written to this disk at all.
          // Only when the backup has one: without it the copy is main's own (`cpSync` with no filter, which handles links and
          // special files differently from a filtered copy).
          ...(backupHasOpencode(dataSrc) ? { leaveOut: [OPENCODE_DATA] } : {}),
          alsoStaged: [join(TOMO_HOME, "data", OPENCODE_DATA)],
          prepare: (staging) => {
            for (const line of opencodeRestoreLines(keepOpencodeData(join(TOMO_HOME, "data"), staging, dataSrc))) console.log(line);
          },
          // The restored database must pass integrity_check before anything live moves.
          verify: (staging) => {
            const db = join(staging, relative(join(TOMO_HOME, "data"), config.dbPath));
            if (existsSync(db)) verifyDbFile(db);
          },
        });
      }
      // Restored to where THIS install keeps them, which is the only place
      // the daemon will look — if SESSIONS_DIR has changed since the backup
      // was taken, the transcripts follow the current setting.
      //
      // INCLUDING WHEN THIS INSTALL HAS NO OVERRIDE AT ALL. The dest used to be
      // `externalSessionsDir()`, which answers null on a default install, and a
      // null dest DROPPED the leg: restoring a backup taken with SESSIONS_DIR
      // set onto an install without it printed "Restore complete." over zero
      // transcripts, with nothing said about the `sessions/` directory sitting
      // unread in the backup. That is the same silent-in-both-directions shape
      // the backup half of this bug had. `config.sessionsDir` IS where this
      // install reads them from — `<TOMO_HOME>/data/sessions` by default — so
      // that is where they go.
      const sessionsSrc = join(backup.path, "sessions");
      const sessionsDest = externalSessionsDir() ?? config.sessionsDir;
      const sessionsLeg: RestoreLeg | null = existsSync(sessionsSrc)
        ? { label: "sessions/", src: sessionsSrc, dest: sessionsDest }
        : null;
      // NESTED LEGS CANNOT SHARE ONE TRANSACTION. restoreLegsStaged stages every
      // leg BESIDE its destination and only then swaps them all, so a staging
      // directory that lives inside another leg's destination is carried away
      // when that outer leg swaps, and its own rename fails onto a path that no
      // longer exists. The default sessions dir is inside `data/`, which is
      // exactly that shape — so it runs as its own transaction, after the first
      // one has put `data/` in place.
      const sessionsNested = sessionsLeg !== null && isInsideDir(sessionsLeg.dest, join(TOMO_HOME, "data"));
      if (sessionsLeg && !sessionsNested) legs.push(sessionsLeg);
      const sdkSrc = join(backup.path, "sdk-sessions");
      if (existsSync(sdkSrc)) {
        legs.push({ label: "sdk-sessions/", src: sdkSrc, dest: config.sdkSessionsDir });
      }

      // BEFORE THE PROMPT, because it is a repair of a PREVIOUS run rather than
      // part of this one: a restore killed mid-swap can leave `~/.tomo/data`
      // absent with a complete copy parked beside it, and declining here should
      // still leave the machine mended rather than broken.
      const leftovers = sweepRestoreLeftovers(
        // Sweep every leg the staged path can own, not just the ones this backup
        // happens to contain — the interrupted run may have had more.
        [
          { label: "config.json", dest: join(TOMO_HOME, "config.json") },
          { label: "data/", dest: join(TOMO_HOME, "data") },
          { label: "sessions/", dest: sessionsDest },
          { label: "sdk-sessions/", dest: config.sdkSessionsDir },
          { label: "workspace/", dest: workspaceRestoreDest(config.workspaceDir) },
        ],
      );
      if (leftovers.length > 0) {
        console.log("Found leftovers from an interrupted restore:");
        for (const item of leftovers) {
          console.log(`  ${item.recovered ? "[recovered]" : "[left in place]"} ${item.path}`);
        }
        for (const item of leftovers.filter((l) => l.recovered)) {
          console.log(`  ${item.label} was missing and has been restored from the copy above.`);
        }
        console.log("Anything still listed is safe to delete once you have checked it.\n");
      }

      const ok = await confirm("Proceed?");
      if (!ok) {
        console.log("Aborted.");
        return;
      }

      // RE-CHECK AFTER THE PROMPT. What survived the checks above describes the
      // directory as it was, and `confirm()` is an unbounded wait — the prompt
      // sits there until a human answers. That window belongs to whoever can
      // write to the backups directory: swap the validated directory out and every
      // `existsSync`/`cpSync` below follows the replacement, while the `rmSync`s
      // still delete the live destinations.
      //
      // COMPARED BY IDENTITY, NOT BY NAME. Re-resolving and comparing only the
      // canonical path catches a symlink swap but not a directory one: rename
      // the original away, `mkdir` an ordinary directory at the same pathname,
      // and both resolutions return the identical string. `dev`+`ino` is what
      // separates "the same directory" from "something else wearing its name".
      //
      // WHAT THIS DOES AND DOES NOT GUARANTEE. It establishes the identity of
      // the backup DIRECTORY ONLY. Its contents are not validated and are not
      // frozen: a child of the backup can be a symlink pointing anywhere
      // (`<backup>/data -> /tmp/outside/data`), and a file inside it can be
      // rewritten at any moment. Neither needs a race to exploit — a backup
      // directory that was already hostile when it was written stays hostile.
      // The `lstat` sweep below closes the top-level symlink case, which is the
      // cheap half; deep content is out of scope, and the backups directory
      // (`~/Backups/tomo`, or `backup.dir`) is trusted to the extent that
      // anything the invoking user can write is.
      if (!sameBackup(backup, resolveBackupPath(date, backupsDir))) {
        console.error(`Backup ${date} changed while waiting for confirmation; aborting without restoring.`);
        process.exit(1);
        return;
      }
      // And the containment check, again: where the live trees resolve to can
      // also move while the prompt waits (a symlinked workspace re-pointed),
      // and a backup that has come to sit inside one would be deleted by the
      // very restore reading it.
      if (target.configured && !backupsDirOrExit("restore", { write: false })) return;

      // Each restore leg is read with `existsSync`, which FOLLOWS a symlink and
      // answers about the target. So a `data` symlink inside an otherwise
      // genuine backup redirects that whole leg out of the tree while the
      // matching `rmSync` still deletes the live one. And a leg of the wrong
      // KIND is just as destructive without any redirection: a regular file
      // named `workspace` passes `existsSync`, the live workspace is deleted,
      // and the file is copied into its place. Both refused here rather than
      // per leg, so the command aborts before it has overwritten anything.
      for (const leg of RESTORE_LEGS) {
        const legPath = join(backup.path, leg);
        let entry;
        try {
          entry = lstatSync(legPath);
        } catch {
          continue; // absent legs are legitimate; each copy is already gated.
        }
        if (entry.isSymbolicLink()) {
          console.error(`Backup ${date} has a symlink at ${leg}; aborting without restoring.`);
          process.exit(1);
          return;
        }
        const wantDir = leg !== "config.json";
        if (wantDir ? !entry.isDirectory() : !entry.isFile()) {
          console.error(
            `Backup ${date} has ${wantDir ? "a non-directory" : "a non-file"} at ${leg}; aborting without restoring.`,
          );
          process.exit(1);
          return;
        }
      }

      console.log();

      // STAGED LEGS FIRST. config.json, data/ and sdk-sessions/ used to be
      // three independent `rmSync` + `cpSync` pairs: the live tree was deleted
      // before anything knew the copy would succeed, and a failure on the third
      // left the first two replaced and the third destroyed. They now go
      // through restoreLegsStaged, which copies everything into siblings and
      // verifies it before a single live byte moves — so the ENOSPC case that
      // motivated this aborts with all three still intact, INCLUDING the
      // workspace below, which is why the staged legs run first.
      try {
        restoreLegsStaged(legs, {
          onLegRestored: (leg) => console.log(`  [ok] ${leg.label}`),
          onWarning: (message) => console.error(`  [warn] ${message}`),
        });
      } catch (err) {
        console.error(`\nRestore failed: ${(err as Error).message}`);
        // "Nothing was replaced" is a claim, and it has to be earned. A rollback
        // that could not put a leg back means something WAS replaced, and the
        // operator needs the path of their original data far more than they need
        // reassurance.
        if (err instanceof StagedRestoreError && !err.rollbackClean) {
          printRecoveryHints(err);
        } else {
          console.error("Nothing was replaced — your existing data is as it was.");
        }
        process.exit(1);
        return;
      }

      // The nested sessions leg, as a second transaction — see sessionsNested.
      // It runs here rather than with the others because `data/` has to be in
      // place first; a failure leaves the staged legs restored and this one not,
      // which is the same trade the workspace leg below makes and is stated
      // rather than hidden.
      if (sessionsLeg && sessionsNested) {
        try {
          restoreLegsStaged([sessionsLeg], {
            onLegRestored: (leg) => console.log(`  [ok] ${leg.label}`),
            onWarning: (message) => console.error(`  [warn] ${message}`),
          });
        } catch (err) {
          console.error(`  [fail] sessions/: ${(err as Error).message}`);
          console.error("\nRestore INCOMPLETE. The other components were restored; the transcripts were");
          console.error(`not. The backup's copy is at ${sessionsSrc}; this install reads them from`);
          console.error(`${sessionsDest}.`);
          process.exit(1);
          return;
        }
      }

      // workspace/ (preserve .claude/ which is populated by init/start).
      //
      // ITS OWN TRANSACTION, after the others: a custom workspace can contain
      // `~/.tomo`, and nested legs cannot share one (see sessionsNested). If it
      // fails, the live workspace is left as it was, and the legs above are
      // already restored and are NOT rolled back with it.
      const workspaceSrc = join(backup.path, "workspace");
      if (existsSync(workspaceSrc)) {
        try {
          restoreWorkspaceFromBackup(workspaceSrc, config.workspaceDir, {
            onLegRestored: (leg) => console.log(`  [ok] ${leg.label}`),
            onWarning: (message) => console.error(`  [warn] ${message}`),
          });
        } catch (err) {
          console.error(`  [fail] workspace/: ${(err as Error).message}`);
          const done = legs.map((leg) => leg.label);
          console.error(
            done.length > 0
              ? `\nRestore INCOMPLETE. ${done.join(", ")} ${done.length === 1 ? "was" : "were"} restored;`
              : "\nRestore INCOMPLETE. This backup carried no config.json, data/, sessions/ or sdk-sessions/;",
          );
          if (err instanceof StagedRestoreError && !err.rollbackClean) {
            console.error("the workspace was not.");
            printRecoveryHints(err);
          } else {
            console.error("the workspace was not, and is as it was before.");
          }
          console.error(`The backup's copy is at ${workspaceSrc}.`);
          process.exit(1);
          return;
        }
      }

      console.log("\nRestore complete.");
    } finally {
      heldOpencodeLock?.release();
      maintenanceLock.release();
      releaseRestoreLock();
    }
  });
