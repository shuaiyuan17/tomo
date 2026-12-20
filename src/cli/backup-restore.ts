import {
  cpSync,
  linkSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  renameSync,
  rmSync,
  statfsSync,
  statSync,
  unlinkSync,
  writeFileSync,
  type Stats,
} from "node:fs";
import { basename, dirname, join, relative, sep } from "node:path";
import { isPidAlive } from "../file-lock.js";
import { isEnoent } from "../fs-utils.js";

/**
 * Staged, all-or-nothing restore of the directory legs of a backup.
 *
 * Deleting a live tree and then copying over it would, on any failure part-way
 * (ENOSPC on a nearly full disk), leave a state that exists in no backup:
 * `~/.tomo/data` gone and the replacement half-written. So every leg is copied
 * into a sibling staging directory and verified first, and only then swapped:
 * the live tree is renamed aside to `<dest>.pre-restore-<ts>` and the staged
 * tree renamed into place. The aside copies are deleted only once every leg
 * has swapped, so a failure at any point has something to roll back to.
 *
 * Staging is a sibling because `rename`, the one step that cannot
 * half-succeed, only works within a filesystem; a temp directory under `/tmp`
 * would degrade the swap into a copy.
 *
 * At the peak, three copies exist at once: the backup, the live tree and the
 * staged copy. A restore that does not fit is refused up front (the
 * free-space check in restoreLegsStaged), naming both numbers, rather than
 * failing with ENOSPC part-way.
 */

/** One component of a backup: a source inside the backup and where it goes. */
export interface RestoreLeg {
  /** Human label for progress and error messages, e.g. `data/`. */
  label: string;
  /** Path inside the backup directory. */
  src: string;
  /** Live destination path. */
  dest: string;
  /** Finishes the staged copy once it matches the backup (throws to abort before anything live moves). */
  prepare?: (staging: string) => void;
  /**
   * Names directly under `src` that are not staged at all: not copied, not
   * compared, not counted for free space. What the backup holds under them
   * never touches the disk the restore writes to.
   */
  leaveOut?: string[];
  /** Trees `prepare` copies into the staged copy, beyond the backup's: counted by the free-space check. One that is not there counts as nothing. */
  alsoStaged?: string[];
  /** Extra check of the staged copy (throws to abort before anything live moves). */
  verify?: (staging: string) => void;
}

/**
 * Seams for tests. Production uses the `node:fs` defaults; the tests inject,
 * for example, a `copy` that throws part-way through.
 */
export interface StagedRestoreIo {
  /** `filter` is false for what a leg leaves out (`RestoreLeg.leaveOut`): it must not be copied. */
  copy?: (src: string, dest: string, filter?: (path: string) => boolean) => void;
  rename?: (from: string, to: string) => void;
  remove?: (path: string) => void;
  /** Bytes free on the volume holding a path; null disables the check. */
  freeSpace?: (path: string) => number | null;
  /**
   * Identity of the volume holding a path, so legs on different volumes are
   * each checked against their own free space; null falls back to grouping
   * by parent directory.
   */
  volumeOf?: (path: string) => string | null;
  /** Timestamp suffix for the staging/pre-restore names. */
  stamp?: string;
  /** Called after each leg is swapped in, for progress output. */
  onLegRestored?: (leg: RestoreLeg) => void;
  /** Non-fatal diagnostics (failed cleanup, rollback trouble). */
  onWarning?: (message: string) => void;
}

/**
 * Copy keeping symlinks as the links they are, their text unchanged: never
 * followed, and a relative one is not made to point into the backup. See
 * `manifestTree` for why that matters here.
 */
function defaultCopy(src: string, dest: string, filter?: (path: string) => boolean): void {
  cpSync(src, dest, { recursive: true, dereference: false, verbatimSymlinks: true, ...(filter ? { filter } : {}) });
}

/** Whether `path`, inside `root`, is under one of the top-level names in `leaveOut`. */
function isLeftOut(root: string, path: string, leaveOut: readonly string[]): boolean {
  if (leaveOut.length === 0) return false;
  const rel = relative(root, path);
  const [top = ""] = rel.split(sep);
  return rel !== "" && leaveOut.includes(top);
}

/**
 * Not `existsSync`, which follows symlinks (a broken link reads as absent) and
 * turns every error into "absent". An EIO on the live `config.json` must not
 * read as "nothing to park": the swap would then rename the staged copy over
 * the original with no pre-restore copy, and a rollback would have nothing to
 * put back while reporting itself clean. Only ENOENT and ENOTDIR mean absent;
 * anything else propagates.
 */
function pathExists(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return false;
    throw err;
  }
}

/**
 * For cleanup after a failure, where a throw would replace the error that
 * matters. "Unknown" reads as "occupied": the cleanup then leaves the path
 * alone, which is the conservative side.
 */
function probablyExists(path: string): boolean {
  try {
    return pathExists(path);
  } catch {
    return true;
  }
}

function occupancy(dest: string): RecoveryHint["occupiedBy"] {
  try {
    return pathExists(dest) ? "the backup's copy" : "nothing";
  } catch {
    return "something that could not be read";
  }
}

/**
 * Entry count, logical size, and an estimate of the allocated size of a tree,
 * symlinks counted as entries in their own right (never followed).
 *
 * `allocated` (blocks, plus a block per directory) is what the free-space
 * check compares against: ten thousand one-byte files are not "10 KB" to the
 * volume that holds them. It is an estimate (block sizes differ between
 * volumes, and a copy un-sparses a sparse file), so the logical size is taken
 * wherever it exceeds the block count.
 */
function measureTree(path: string, leaveOut: readonly string[] = []): { entries: number; bytes: number; allocated: number } {
  const st = lstatSync(path);
  if (!st.isDirectory()) return { entries: 1, bytes: st.size, allocated: allocatedSize(st) };

  let entries = 0;
  let bytes = 0;
  let allocated = DIRECTORY_ALLOWANCE;
  for (const entry of readdirSync(path, { withFileTypes: true })) {
    // Names a restore leg leaves out are not walked at all: never read, and an unreadable one cannot fail the count.
    if (leaveOut.includes(entry.name)) continue;
    const child = join(path, entry.name);
    entries += 1;
    if (entry.isDirectory()) {
      const sub = measureTree(child);
      entries += sub.entries;
      bytes += sub.bytes;
      allocated += sub.allocated;
    } else {
      const cst = lstatSync(child);
      bytes += cst.size;
      allocated += allocatedSize(cst);
    }
  }
  return { entries, bytes, allocated };
}

/** One block per directory entry: what a directory costs before it holds anything. */
const DIRECTORY_ALLOWANCE = 4096;

function allocatedSize(st: Stats): number {
  return Math.max(st.size, (st.blocks ?? 0) * 512);
}

/**
 * A structural manifest of a tree: every entry, its kind, and its size or link
 * target, in a fixed order. This is the verification of a staged copy.
 *
 * It is a real check only because the copy keeps links as written
 * (`defaultCopy`), so source and staging have identical structure, link
 * texts included. `backup create` keeps them the same way (`copyIfExists` in
 * backup.ts).
 *
 * Not a checksum: backups carry no manifest to check against, so a hash would
 * only prove the copy matches a source just read, at the cost of reading every
 * byte twice. Shape plus per-entry size catches a copy that stopped early,
 * skipped an entry or inflated a link, and names the entry.
 */
function manifestTree(root: string, leaveOut: readonly string[] = []): string[] {
  const out: string[] = [];
  const walk = (path: string, rel: string): void => {
    if (rel !== "" && !rel.includes("/") && leaveOut.includes(rel)) return;
    const st = lstatSync(path);
    // Path and link target are JSON-quoted so a tab or newline in a name
    // cannot forge a record boundary.
    const at = JSON.stringify(rel);
    if (st.isDirectory()) {
      out.push(`${at}\tdir`);
      for (const name of readdirSync(path).sort()) {
        walk(join(path, name), rel === "" ? name : `${rel}/${name}`);
      }
    } else if (st.isSymbolicLink()) {
      out.push(`${at}\tlink\t${JSON.stringify(readlinkSync(path))}`);
    } else if (st.isFile()) {
      out.push(`${at}\tfile\t${st.size}`);
    } else {
      out.push(`${at}\tother`);
    }
  };
  walk(root, "");
  return out;
}

/** The first entry on which two manifests disagree, worded for a message. */
function firstDifference(want: string[], got: string[]): string | null {
  const describe = (line: string | undefined): string => {
    if (line === undefined) return "nothing";
    const [rel, kind, extra] = line.split("\t");
    return `${rel === '""' ? "." : rel} (${kind}${extra !== undefined ? ` ${extra}` : ""})`;
  };
  const n = Math.max(want.length, got.length);
  for (let i = 0; i < n; i++) {
    if (want[i] === got[i]) continue;
    return `expected ${describe(want[i])}, staged ${describe(got[i])}`;
  }
  return null;
}

function defaultStamp(): string {
  const now = new Date();
  const p = (n: number): string => String(n).padStart(2, "0");
  return `${now.getFullYear()}${p(now.getMonth() + 1)}${p(now.getDate())}`
    + `-${p(now.getHours())}${p(now.getMinutes())}${p(now.getSeconds())}-${process.pid}`;
}

/**
 * A leg whose original data could not be put back where it belongs. Only
 * produced when a rollback fails (a read-only remount, EIO on the device),
 * which is exactly when the operator must not be told "nothing was replaced".
 */
export interface RecoveryHint {
  label: string;
  /** The live path, and what is sitting there now. */
  dest: string;
  occupiedBy:
    | "the backup's copy"
    | "nothing"
    | "something that could not be read"
    | "something that appeared during the restore";
  /** Where the original data is. */
  preRestore: string;
}

/**
 * Thrown by {@link restoreLegsStaged}. `rollbackClean` is the question the CLI
 * has to answer before it prints anything reassuring.
 */
export class StagedRestoreError extends Error {
  readonly rollbackClean: boolean;
  readonly recovery: RecoveryHint[];

  constructor(message: string, opts: { cause?: unknown; rollbackClean: boolean; recovery?: RecoveryHint[] }) {
    super(message, { cause: opts.cause });
    this.name = "StagedRestoreError";
    this.rollbackClean = opts.rollbackClean;
    this.recovery = opts.recovery ?? [];
  }
}

/** `dest` need not exist yet; the nearest ancestor that does stands in for it. */
function nearestExisting(path: string): string {
  let probe = path;
  for (let i = 0; i < 40; i++) {
    try {
      lstatSync(probe);
      return probe;
    } catch {
      const parent = dirname(probe);
      if (parent === probe) return probe;
      probe = parent;
    }
  }
  return probe;
}

/** Bytes free on the filesystem holding `path`, or null if it cannot be read. */
function defaultFreeSpace(path: string): number | null {
  try {
    const fs = statfsSync(nearestExisting(path));
    return Number(fs.bavail) * Number(fs.bsize);
  } catch {
    return null;
  }
}

/** The device holding `path`: two paths with the same one share free space. */
function defaultVolumeOf(path: string): string | null {
  try {
    return String(statSync(nearestExisting(path)).dev);
  } catch {
    return null;
  }
}

/** A byte count for a CLI line: "512 B", "1.5 KB", "3.2 MB", "1.25 GB". */
export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

interface StagedLeg {
  leg: RestoreLeg;
  staging: string;
  /** Where the live tree was moved aside to, or null if there was none. */
  preRestore: string | null;
}

/**
 * Restore every leg, or none of them.
 *
 * Throws on failure. Whatever it throws, the live destinations are either all
 * restored or all exactly as they were — never a mixture, and never missing.
 */
export function restoreLegsStaged(legs: RestoreLeg[], io: StagedRestoreIo = {}): void {
  const copy = io.copy ?? defaultCopy;
  const rename = io.rename ?? renameSync;
  const remove = io.remove ?? ((path: string) => rmSync(path, { recursive: true, force: true }));
  const stamp = io.stamp ?? defaultStamp();
  const warn = io.onWarning ?? (() => undefined);

  const staged: StagedLeg[] = [];

  // Phase 0: is there room for the staged copy beside the live tree? Checked
  // per volume: `config.sdkSessionsDir` can sit on a different disk from
  // `~/.tomo`, and one sum against one volume would pass while the other
  // fills, or refuse for bytes that were never going there.
  const freeSpace = io.freeSpace ?? defaultFreeSpace;
  const volumeOf = io.volumeOf ?? defaultVolumeOf;
  // Legs whose volume cannot be identified are pooled: two of them might
  // share a disk, and vouching for each separately would let both pass on
  // free space that only one of them can have. Pooling can refuse a restore
  // that would have fit; splitting can pass one that will not.
  const volumes = new Map<string, { at: string; needed: number }>();
  for (const leg of legs) {
    const at = dirname(leg.dest);
    const key = volumeOf(at) ?? "unknown";
    const volume = volumes.get(key) ?? { at, needed: 0 };
    try {
      volume.needed += measureTree(leg.src, leg.leaveOut ?? []).allocated;
    } catch { /* unreadable leg: the copy will report it */ }
    for (const extra of leg.alsoStaged ?? []) {
      try {
        volume.needed += measureTree(extra).allocated;
      } catch { /* not there, or unreadable: `prepare` decides what that means */ }
    }
    volumes.set(key, volume);
  }
  for (const volume of volumes.values()) {
    const available = freeSpace(volume.at);
    if (available !== null && available < volume.needed) {
      throw new StagedRestoreError(
        `not enough free space to stage the restore: at least ${formatBytes(volume.needed)} needed, `
        + `${formatBytes(available)} available on the volume holding ${volume.at}. `
        + "Staging keeps your current data in place until the copy has succeeded, so a restore "
        + "needs room for both copies at once.",
        { rollbackClean: true },
      );
    }
  }

  // Phase 1: copy and verify. Nothing live is touched, so any failure is a
  // clean abort.
  try {
    for (const leg of legs) {
      const staging = `${leg.dest}.restoring-${stamp}`;
      if (pathExists(staging)) remove(staging);
      mkdirSync(dirname(staging), { recursive: true });
      const leaveOut = leg.leaveOut ?? [];
      if (leaveOut.length > 0) copy(leg.src, staging, (path) => !isLeftOut(leg.src, path, leaveOut));
      else copy(leg.src, staging);

      const difference = firstDifference(manifestTree(leg.src, leaveOut), manifestTree(staging, leaveOut));
      if (difference !== null) {
        throw new Error(`${leg.label}: staged copy does not match the backup (${difference})`);
      }
      leg.prepare?.(staging);
      try {
        leg.verify?.(staging);
      } catch (err) {
        throw new Error(`${leg.label}: staged copy failed its check (${(err as Error).message})`, { cause: err });
      }

      staged.push({ leg, staging, preRestore: null });
    }
  } catch (err) {
    for (const s of staged) safely(() => remove(s.staging), warn, `remove staging copy ${s.staging}`);
    // The staging directory of the leg that failed, which never made the list.
    for (const leg of legs) {
      const staging = `${leg.dest}.restoring-${stamp}`;
      if (probablyExists(staging)) safely(() => remove(staging), warn, `remove staging copy ${staging}`);
    }
    if (err instanceof StagedRestoreError) throw err;
    // Nothing live was touched, so the rollback is vacuously clean.
    throw new StagedRestoreError((err as Error).message, { cause: err, rollbackClean: true });
  }

  // Phase 2: swap, two renames per leg. A failure rolls the swapped legs back.
  const swapped: StagedLeg[] = [];
  try {
    for (const s of staged) {
      if (pathExists(s.leg.dest)) {
        // Recorded only once the rename has happened: `preRestore` set means
        // "the original is there", which every path below relies on.
        const preRestore = `${s.leg.dest}.pre-restore-${stamp}`;
        if (pathExists(preRestore)) remove(preRestore);
        rename(s.leg.dest, preRestore);
        s.preRestore = preRestore;
      }
      mkdirSync(dirname(s.leg.dest), { recursive: true });
      rename(s.staging, s.leg.dest);
      swapped.push(s);
      io.onLegRestored?.(s.leg);
    }
  } catch (err) {
    const recovery = rollback(swapped, rename, remove, warn);

    // The leg that failed mid-swap, plus any that never started: put their
    // originals back and clear their staging copies.
    for (const s of staged) {
      if (swapped.includes(s)) continue;
      const parked = s.preRestore;
      if (parked) {
        // Putting the original back is a rename onto the live path, which for
        // a file leg overwrites whatever is there, so only an absent path
        // qualifies. Something there cannot be the backup's copy (that rename
        // is the one that failed): it is foreign, and the operator is told.
        let destState: "absent" | "occupied" | "unknown";
        try {
          destState = pathExists(s.leg.dest) ? "occupied" : "absent";
        } catch {
          destState = "unknown";
        }
        if (destState === "absent") {
          try {
            rename(parked, s.leg.dest);
            s.preRestore = null;
          } catch (restoreErr) {
            warn(`Could not restore ${s.leg.label} from ${parked}: ${(restoreErr as Error).message}`);
            recovery.push({ label: s.leg.label, dest: s.leg.dest, occupiedBy: occupancy(s.leg.dest), preRestore: parked });
          }
        } else {
          warn(`${s.leg.dest} is ${destState === "occupied" ? "occupied" : "unreadable"}; leaving ${parked} where it is`);
          recovery.push({
            label: s.leg.label,
            dest: s.leg.dest,
            occupiedBy: destState === "occupied"
              ? "something that appeared during the restore"
              : "something that could not be read",
            preRestore: parked,
          });
        }
      }
      if (probablyExists(s.staging)) safely(() => remove(s.staging), warn, `remove staging copy ${s.staging}`);
    }

    throw new StagedRestoreError((err as Error).message, {
      cause: err,
      rollbackClean: recovery.length === 0,
      recovery,
    });
  }

  // Phase 3: every leg is in place; only now is the old data expendable.
  for (const s of swapped) {
    if (!s.preRestore) continue;
    safely(() => remove(s.preRestore!), warn, `remove pre-restore copy ${s.preRestore}`);
  }
}

/**
 * Undo the swaps that did happen, newest first, and report anything that could
 * not be undone.
 *
 * The destination is never left empty. The rollback is two renames (restored
 * tree out, original back in), and the second can fail on its own (read-only
 * remount, EIO). Then the restored tree is moved back so something valid
 * occupies the path, and the leg is reported for manual recovery with the
 * location of the original.
 *
 * Failures are reported, never thrown: the caller is already throwing the
 * original error, the only description of what went wrong.
 */
function rollback(
  swapped: StagedLeg[],
  rename: (from: string, to: string) => void,
  remove: (path: string) => void,
  warn: (message: string) => void,
): RecoveryHint[] {
  const recovery: RecoveryHint[] = [];

  for (const s of [...swapped].reverse()) {
    let movedAside = false;
    try {
      if (pathExists(s.leg.dest)) {
        if (pathExists(s.staging)) remove(s.staging);
        rename(s.leg.dest, s.staging);
        movedAside = true;
      }
      if (s.preRestore) rename(s.preRestore, s.leg.dest);
    } catch (err) {
      warn(`Could not roll ${s.leg.label} back: ${(err as Error).message}`);
      if (movedAside && !probablyExists(s.leg.dest)) {
        // Put something valid back at the live path: the backup's copy is
        // wrong but complete, and an absent directory is neither.
        try {
          rename(s.staging, s.leg.dest);
        } catch (putBackErr) {
          warn(`Could not put ${s.leg.label} back at ${s.leg.dest}: ${(putBackErr as Error).message}`);
        }
      }
      if (s.preRestore) {
        recovery.push({ label: s.leg.label, dest: s.leg.dest, occupiedBy: occupancy(s.leg.dest), preRestore: s.preRestore });
      }
      continue;
    }
    safely(() => {
      if (probablyExists(s.staging)) remove(s.staging);
    }, warn, `remove staging copy ${s.staging}`);
  }

  return recovery;
}

function safely(fn: () => void, warn: (message: string) => void, what: string): void {
  try {
    fn();
  } catch (err) {
    warn(`Could not ${what}: ${(err as Error).message}`);
  }
}

/** What a sweep found and, for a recovered leg, what it did about it. */
export interface Leftover {
  label: string;
  path: string;
  kind: "staging" | "pre-restore";
  /** True when this was moved back to the live path. */
  recovered: boolean;
}

/**
 * Look for the leftovers of an interrupted restore, and put back anything the
 * live path is missing.
 *
 * A restore killed inside phase 2 (`tomo restart`, a laptop lid, an OOM) leaves
 * the live tree parked at `<dest>.pre-restore-<ts>` with either the staged copy
 * or nothing at `dest`. The stamp carries a pid, so a later run's own cleanup
 * never matches an earlier run's names.
 *
 * Recovery covers only the unambiguous case: `dest` missing and exactly one
 * parked copy. When `dest` exists, only the operator can say which is newer;
 * when two are parked, stamps from the same second cannot be ordered. Both
 * are reported and left alone.
 *
 * Names are parsed, not prefix-matched: what this moves onto a live path
 * becomes the live data, so only the exact
 * `<dest>.pre-restore-YYYYMMDD-HHMMSS-<pid>` shape qualifies. A user's own
 * `data.pre-restore-old` is not even reported.
 *
 * Not safe beside another restore: between the two renames of a swap the live
 * path is missing, and this would move the other run's parked original back.
 * Hold {@link acquireRestoreLock}.
 */
export function sweepRestoreLeftovers(
  legs: readonly { label: string; dest: string }[],
  io: { rename?: (from: string, to: string) => void } = {},
): Leftover[] {
  const rename = io.rename ?? renameSync;
  const found: Leftover[] = [];

  for (const leg of legs) {
    const dir = dirname(leg.dest);
    const prefix = basename(leg.dest);
    let names: string[];
    try {
      names = readdirSync(dir);
    } catch {
      continue;
    }

    const staging = leftoverNames(names, `${prefix}.restoring-`);
    const parked = leftoverNames(names, `${prefix}.pre-restore-`);

    for (const item of staging) {
      found.push({ label: leg.label, path: join(dir, item.name), kind: "staging", recovered: false });
    }

    let destMissing = false;
    if (parked.length === 1) {
      try {
        destMissing = !pathExists(leg.dest);
      } catch {
        destMissing = false; // unreadable is not absent; report, do not move.
      }
    }
    for (const item of parked) {
      const path = join(dir, item.name);
      let recovered = false;
      if (destMissing) {
        try {
          rename(path, leg.dest);
          recovered = true;
        } catch { /* reported below as an un-recovered leftover */ }
      }
      found.push({ label: leg.label, path, kind: "pre-restore", recovered });
    }
  }

  return found;
}

/** The suffix `defaultStamp` writes: `YYYYMMDD-HHMMSS-<pid>`. */
const STAMP = /^(\d{8}-\d{6})-(\d+)$/;

/** Names under `prefix` that carry a well-formed stamp, oldest first. */
function leftoverNames(names: string[], prefix: string): { name: string; stamp: string; pid: number }[] {
  const out: { name: string; stamp: string; pid: number }[] = [];
  for (const name of names) {
    if (!name.startsWith(prefix)) continue;
    const [, stamp, pid] = STAMP.exec(name.slice(prefix.length)) ?? [];
    if (stamp === undefined || pid === undefined) continue;
    out.push({ name, stamp, pid: Number(pid) });
  }
  return out.sort((a, b) => a.stamp.localeCompare(b.stamp) || a.pid - b.pid);
}

// --------------------------------------------------------------------------
// One restore at a time
// --------------------------------------------------------------------------

/** The lock is held by a restore that is still running. */
export class RestoreLockHeldError extends Error {
  readonly lockPath: string;
  readonly holderPid: number | null;

  constructor(lockPath: string, holderPid: number | null) {
    super(
      `another restore is in progress${holderPid === null ? "" : ` (pid ${holderPid})`}; `
      + `if it is not, remove ${lockPath}`,
    );
    this.name = "RestoreLockHeldError";
    this.lockPath = lockPath;
    this.holderPid = holderPid;
  }
}

/** The file {@link acquireRestoreLock} holds, in the Tomo home. */
export function restoreLockPath(dir: string): string {
  return join(dir, "restore.lock");
}

/**
 * The pid of a restore working on `dir` right now, or null. Looks only:
 * nothing is created. Null only when there is no lock file, or its pid is
 * gone (the stale lock a restore would itself take over). A lock file that
 * cannot be read, or holds no pid, throws: a restore always writes its pid
 * before the file appears, so that is not a lock anyone can vouch for.
 */
export function liveRestorePid(dir: string, isAlive: (pid: number) => boolean = isPidAlive): number | null {
  const path = restoreLockPath(dir);
  let text: string;
  try {
    text = readFileSync(path, "utf-8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw new Error(`cannot read ${path} (${(err as Error).message})`, { cause: err });
  }
  const pid = /^\d+$/.test(text.trim()) ? Number.parseInt(text.trim(), 10) : Number.NaN;
  if (!Number.isInteger(pid) || pid <= 0) throw new Error(`${path} does not hold a restore's pid`);
  return isAlive(pid) ? pid : null;
}

/**
 * Serialize restores on one `~/.tomo`. Returns the release function.
 *
 * {@link sweepRestoreLeftovers} moves a parked copy back when the live path is
 * missing, and it is missing between the two renames of every swap: a second
 * `tomo backup restore` starting then would move the first one's original
 * back, and the first's rollback would have nothing left. The daemon-running
 * check does not serialize two CLIs; this does.
 *
 * The pid is written to a private file and the lock is `link`ed from it
 * (atomic, fails if the name exists), so a lock is never visible without its
 * pid, and no stopped process can later write through a descriptor to a name
 * taken from it.
 *
 * Staleness is judged by pid, not age: a large restore legitimately runs long.
 * A recycled pid reads as alive and the restore is refused, naming the lock
 * path; a running restore can never read as dead.
 *
 * Two takers judging the same lock stale must not both remove and recreate it
 * (the second removal would take the first's fresh lock), so a takeover
 * happens under a claim lock of the same construction (`restore.lock.claim`),
 * inside which the verdict is re-read. The claim itself is never taken over:
 * that would be the same race one level down.
 */
export function acquireRestoreLock(
  dir: string,
  io: { pid?: number; isAlive?: (pid: number) => boolean } = {},
): () => void {
  const lockPath = restoreLockPath(dir);
  const pid = io.pid ?? process.pid;
  const isAlive = io.isAlive ?? isPidAlive;
  mkdirSync(dir, { recursive: true });

  const release = (): void => {
    try {
      if (readLockPid(lockPath) === pid) unlinkSync(lockPath);
    } catch { /* already gone */ }
  };

  if (linkLock(lockPath, pid)) return release;

  const holder = readLockPid(lockPath);
  if (holder !== null && isAlive(holder)) throw new RestoreLockHeldError(lockPath, holder);

  // Holder gone (or the file is not something this module wrote). Take over
  // only with the claim held, and only if the verdict still stands then.
  // The claim is never stolen, whatever its pid says (see above). It is held
  // for microseconds, so a leftover one means a taker died inside that window;
  // the refusal names the file to remove.
  const claimPath = `${lockPath}.claim`;
  if (!linkLock(claimPath, pid)) throw new RestoreLockHeldError(claimPath, readLockPid(claimPath));
  try {
    const now = readLockPid(lockPath);
    if (now !== holder && now !== null && isAlive(now)) throw new RestoreLockHeldError(lockPath, now);
    try {
      unlinkSync(lockPath);
    } catch { /* already gone */ }
    // Someone linking fresh between the unlink and this is a legitimate holder.
    if (!linkLock(lockPath, pid)) throw new RestoreLockHeldError(lockPath, readLockPid(lockPath));
  } finally {
    try {
      if (readLockPid(claimPath) === pid) unlinkSync(claimPath);
    } catch { /* already gone */ }
  }
  return release;
}

/**
 * Create `target` holding `pid`, atomically and only if it does not exist:
 * write a private file, `link` it into place, remove the private file.
 */
function linkLock(target: string, pid: number): boolean {
  const mine = `${target}.${pid}`;
  writeFileSync(mine, `${pid}\n`);
  try {
    linkSync(mine, target);
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "EEXIST") return false;
    throw err;
  } finally {
    try {
      unlinkSync(mine);
    } catch { /* nothing to do */ }
  }
}

/** Null: no lock file, or one with no pid in it. One that cannot be read may be a live restore's, so it is refused as held. */
function readLockPid(lockPath: string): number | null {
  let text: string;
  try {
    text = readFileSync(lockPath, "utf-8");
  } catch (err) {
    if (isEnoent(err)) return null;
    throw new RestoreLockHeldError(lockPath, null);
  }
  const n = Number.parseInt(text.trim(), 10);
  return Number.isInteger(n) && n > 0 ? n : null;
}
