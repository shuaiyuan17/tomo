import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { writeJsonAtomicSync } from "../fs-utils.js";
import { log } from "../logger.js";

/**
 * Entries older than this are dropped on the next write. A period's cooldown
 * (6h, see runner.ts) is long expired by then, and a past period that has been
 * rolled up never comes due again: an old entry only grows the file.
 */
export const NUDGE_COOLDOWN_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * Tolerance for a timestamp that sits in the future. A little skew is normal
 * (NTP nudges, a file written by a machine seconds ahead); beyond this the
 * clock moved backwards (a large NTP correction) and the entry is garbage. A
 * timestamp years ahead would otherwise suppress its period until the clock
 * caught up, since the check is `now - last < COOLDOWN`.
 */
export const NUDGE_COOLDOWN_FUTURE_SLACK_MS = 5 * 60 * 1000;

interface NudgeCooldownFile {
  version: number;
  /** `${sessionKey}:${level}:${period}` → epoch ms of the last nudge. */
  nudged: Record<string, number>;
}

const FILE_VERSION = 1;

function isCooldownFile(raw: unknown): raw is NudgeCooldownFile {
  if (typeof raw !== "object" || raw === null) return false;
  const { version, nudged } = raw as Partial<NudgeCooldownFile>;
  return version === FILE_VERSION
    && typeof nudged === "object" && nudged !== null && !Array.isArray(nudged);
}

/** Is this timestamp usable as a cooldown start at `now`? */
function isUsable(ts: unknown, now: number): ts is number {
  return typeof ts === "number" && Number.isFinite(ts)
    && ts <= now + NUDGE_COOLDOWN_FUTURE_SLACK_MS
    && now - ts < NUDGE_COOLDOWN_RETENTION_MS;
}

/**
 * The rollup runner's per-period nudge cooldown, persisted so a daemon restart
 * does not re-arm every period. Reads never touch the disk; a write is one
 * small atomic file rewrite per nudge (a handful per hour at most).
 *
 * Two instances over one path would each rewrite the whole file from their own
 * view, the last writer erasing the other's entries. Two defences:
 *
 *  - `nudgeCooldownStore(path)` returns a process-wide singleton per path, so
 *    everything in one process shares one map (and one corrupt-file warning).
 *  - every write re-reads the file and merges, newest timestamp per key, so a
 *    concurrent or stale writer cannot erase entries it never knew about, and
 *    a store that loaded corruption cannot clobber a file someone just
 *    repaired.
 *
 * Cross-process sharing is out of scope: the daemon is the only writer, and
 * with the merge a stray second process costs a lost entry at worst, never a
 * corrupt file (writes are an atomic rename).
 *
 * Pass a null filePath for a purely in-memory store (tests).
 */
export class NudgeCooldownStore {
  private nudged = new Map<string, number>();

  constructor(private readonly filePath: string | null) {
    this.load();
  }

  /**
   * Epoch ms of the last nudge for this key, or undefined if there is no
   * usable one: never nudged, aged out, or stamped in the future by a clock
   * since corrected backwards.
   */
  get(key: string, now = Date.now()): number | undefined {
    const ts = this.nudged.get(key);
    if (ts === undefined) return undefined;
    if (!isUsable(ts, now)) {
      this.nudged.delete(key);
      return undefined;
    }
    return ts;
  }

  /** Record a nudge and persist (pruning stale entries in the same write). */
  set(key: string, now: number): void {
    this.nudged.set(key, now);
    this.persist(now);
  }

  /**
   * Drops an entry: the runner arms a cooldown before the nudge turn (see
   * runner.ts) and takes it back when the turn never ran. A map delete alone
   * is not enough: `persist` merges over the file, so the entry would come
   * back from disk on the next write.
   */
  clear(key: string): void {
    this.nudged.delete(key);
    this.persist(Date.now(), key);
  }

  /** For tests and diagnostics. */
  size(): number {
    return this.nudged.size;
  }

  /** Read the file into a map. `corrupt` distinguishes unreadable from absent. */
  private read(now: number): { entries: Map<string, number>; corrupt: boolean } {
    const entries = new Map<string, number>();
    if (!this.filePath || !existsSync(this.filePath)) return { entries, corrupt: false };
    try {
      const raw: unknown = JSON.parse(readFileSync(this.filePath, "utf-8"));
      // Valid JSON of the wrong shape (another version, a `nudged` that is not
      // a record) is corruption too: read as empty, it would be overwritten as
      // version 1 without a warning.
      if (!isCooldownFile(raw)) throw new Error("unexpected shape");
      for (const [key, ts] of Object.entries(raw.nudged)) {
        if (isUsable(ts, now)) entries.set(key, ts);
      }
      return { entries, corrupt: false };
    } catch {
      return { entries: new Map(), corrupt: true };
    }
  }

  /**
   * A missing file is a first run. A corrupt or unreadable one: start empty and
   * say so once (load runs once per store, and stores are shared per path);
   * the next nudge rewrites it.
   */
  private load(): void {
    const { entries, corrupt } = this.read(Date.now());
    this.nudged = entries;
    if (corrupt) {
      log.warn({ file: this.filePath }, "Could not load rollup nudge cooldowns; starting empty");
    }
  }

  private persist(now: number, drop?: string): void {
    if (!this.filePath) return;
    try {
      mkdirSync(dirname(this.filePath), { recursive: true });
      // Merge this view over what is on disk now, newest timestamp per key.
      // `read` drops aged-out and future-dated entries, so this also prunes.
      const merged = this.read(now).entries;
      for (const [key, ts] of this.nudged) {
        if (!isUsable(ts, now)) continue;
        const disk = merged.get(key);
        if (disk === undefined || ts > disk) merged.set(key, ts);
      }
      // After the merge, or the disk copy would resurrect the cleared entry:
      // the merge protects entries this store never saw, and a clear is about
      // one it did.
      if (drop !== undefined) merged.delete(drop);
      this.nudged = merged;
      const data: NudgeCooldownFile = { version: FILE_VERSION, nudged: Object.fromEntries(merged) };
      writeJsonAtomicSync(this.filePath, data);
    } catch (err) {
      // Losing the file costs only the restart guarantee, never a nudge.
      log.warn({ err, file: this.filePath }, "Could not persist rollup nudge cooldowns");
    }
  }
}

const stores = new Map<string, NudgeCooldownStore>();

/**
 * The store for `path`, shared process-wide, so two RollupRunners in one
 * process never hold independent snapshots of the same file.
 */
export function nudgeCooldownStore(path: string): NudgeCooldownStore {
  const key = resolve(path);
  let store = stores.get(key);
  if (!store) {
    store = new NudgeCooldownStore(key);
    stores.set(key, store);
  }
  return store;
}

/** Drop the shared instances. Only tests need this (a real restart is a process). */
export function resetNudgeCooldownStores(): void {
  stores.clear();
}
