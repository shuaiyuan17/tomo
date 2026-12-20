import { mkdirSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { isEnoent, writeJsonAtomicSync } from "../fs-utils.js";
import { isRecord } from "../is-record.js";
import { log } from "../logger.js";

/** A 6 h cooldown is long expired by then, and a rolled-up period never comes due again. */
export const NUDGE_COOLDOWN_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;

/** Beyond this the clock moved back, and the entry would suppress its period until the clock caught up. */
export const NUDGE_COOLDOWN_FUTURE_SLACK_MS = 5 * 60 * 1000;

interface NudgeCooldownFile {
  version: number;
  /** `${sessionKey}:${level}:${period}` → epoch ms of the last nudge. */
  nudged: Record<string, number>;
}

const FILE_VERSION = 1;

function isCooldownFile(raw: unknown): raw is NudgeCooldownFile {
  return isRecord(raw) && raw.version === FILE_VERSION && isRecord(raw.nudged);
}

/** Is this timestamp usable as a cooldown start at `now`? */
function isUsable(ts: unknown, now: number): ts is number {
  return typeof ts === "number" && Number.isFinite(ts)
    && ts <= now + NUDGE_COOLDOWN_FUTURE_SLACK_MS
    && now - ts < NUDGE_COOLDOWN_RETENTION_MS;
}

/**
 * The runner's per-period cooldown, persisted so a restart does not re-arm
 * every period. Reads stay in memory. One instance per path per process
 * (`nudgeCooldownStore`), and each write re-reads and merges newest-per-key,
 * so no writer erases entries it never knew. An unreadable file is never
 * written over (memory only until it reads again). Null path: in-memory.
 */
export class NudgeCooldownStore {
  private nudged = new Map<string, number>();
  /** Said once per stretch of unreadable reads (load runs once per store, and stores are shared per path). */
  private reportedUnreadable = false;

  constructor(private readonly filePath: string | null) {
    this.load();
  }

  /** Undefined: never nudged, aged out, or stamped in the future. */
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

  /** A map delete alone would come back from disk at the next merge. */
  clear(key: string): void {
    this.nudged.delete(key);
    this.persist(Date.now(), key);
  }

  /** For tests and diagnostics. */
  size(): number {
    return this.nudged.size;
  }

  /** Read the file into a map. `unreadable`: it exists and what it holds is unknown. */
  private read(now: number): { entries: Map<string, number>; unreadable: boolean } {
    const entries = new Map<string, number>();
    if (!this.filePath) return { entries, unreadable: false };
    let text: string;
    try {
      text = readFileSync(this.filePath, "utf-8");
    } catch (err) {
      return { entries, unreadable: !isEnoent(err) };
    }
    let raw: unknown;
    try {
      raw = JSON.parse(text);
    } catch {
      return { entries, unreadable: true };
    }
    // Valid JSON of the wrong shape (another version, a `nudged` that is not
    // a record) is unreadable too: written over as version 1, it would be lost.
    if (!isCooldownFile(raw)) return { entries, unreadable: true };
    for (const [key, ts] of Object.entries(raw.nudged)) {
      if (isUsable(ts, now)) entries.set(key, ts);
    }
    return { entries, unreadable: false };
  }

  private noteUnreadable(unreadable: boolean): void {
    if (!unreadable) {
      this.reportedUnreadable = false;
      return;
    }
    if (this.reportedUnreadable) return;
    this.reportedUnreadable = true;
    log.warn({ file: this.filePath }, "Could not read rollup nudge cooldowns; keeping them in memory only, and the file is not written until it reads again");
  }

  /** A missing file is a first run; an unreadable one starts empty in memory and is left as it is. */
  private load(): void {
    const { entries, unreadable } = this.read(Date.now());
    this.nudged = entries;
    this.noteUnreadable(unreadable);
  }

  private persist(now: number, drop?: string): void {
    if (!this.filePath) return;
    try {
      mkdirSync(dirname(this.filePath), { recursive: true });
      // Merge this view over what is on disk now, newest timestamp per key.
      // `read` drops aged-out and future-dated entries, so this also prunes.
      const disk = this.read(now);
      this.noteUnreadable(disk.unreadable);
      if (disk.unreadable) return;
      const merged = disk.entries;
      for (const [key, ts] of this.nudged) {
        if (!isUsable(ts, now)) continue;
        const onDisk = merged.get(key);
        if (onDisk === undefined || ts > onDisk) merged.set(key, ts);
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

/** Shared process-wide, so no two snapshots of one file. */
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
