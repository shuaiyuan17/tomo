import { mkdirSync, readFileSync, renameSync, statfsSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { DiskGuardConfig } from "./config.js";
import { log } from "./logger.js";

/**
 * Free-space guard for the disk that holds `~/.tomo`.
 *
 * A full disk has stopped Tomo twice: registry writes kept "in memory", a
 * usage row lost, crash-recovery records unwritten, and every turn after that
 * stuck. This checks the free space every few minutes and turns it into a
 * level other parts read:
 *
 *  - `low`      (under `lowFreeGB`): a warning in the log (on entry, then at
 *               most hourly) and in `tomo status`; heavy optional work defers
 *               (`tomo backup create` onto this disk refuses unless forced).
 *  - `critical` (under `criticalFreeGB`): an error in the log and ONE message
 *               to the owner, not repeated until the disk has been back above
 *               `lowFreeGB` (so hovering around the line does not spam); the
 *               archive image strip, which needs room for a temporary copy,
 *               defers too.
 *
 * The level is published three ways: `diskPressure()` in this process,
 * `data/disk-guard.json` for other processes (`tomo status`, `tomo backup`,
 * scripts), and the log lines. It never blocks the owner's own messages.
 */

export type DiskLevel = "ok" | "low" | "critical";

/** GiB, as `df -h` and the macOS storage panel's "available" count them. */
export const GIB = 1024 ** 3;
/** Least time between two "still low" warnings. */
export const DISK_LOW_REPEAT_MS = 60 * 60_000;

export function diskLevel(freeBytes: number, cfg: Pick<DiskGuardConfig, "lowFreeGB" | "criticalFreeGB">): DiskLevel {
  if (freeBytes < cfg.criticalFreeGB * GIB) return "critical";
  if (freeBytes < cfg.lowFreeGB * GIB) return "low";
  return "ok";
}

/** Bytes available to this user on the volume holding `path` (its nearest existing ancestor), or null. */
export function freeBytesAt(path: string, statfs: typeof statfsSync = statfsSync): number | null {
  let p = path;
  for (;;) {
    try {
      const fs = statfs(p);
      return Number(fs.bavail) * Number(fs.bsize);
    } catch {
      const parent = dirname(p);
      if (parent === p) return null;
      p = parent;
    }
  }
}

export const formatGiB = (bytes: number): string => (bytes / GIB).toFixed(1);

/** Where the daemon publishes the guard's state for other processes. */
export function diskGuardStatePath(tomoHome: string): string {
  return join(tomoHome, "data", "disk-guard.json");
}

/** What `data/disk-guard.json` holds. */
export interface DiskGuardState {
  level: DiskLevel;
  freeBytes: number;
  path: string;
  checkedAt: number;
  lowFreeGB: number;
  criticalFreeGB: number;
}

/**
 * The last state another process wrote, or null (no file, unreadable, or
 * older than `maxAgeMs` — a stale "low" from a daemon that stopped long ago
 * must not keep refusing backups).
 */
export function readDiskGuardState(statePath: string, now = Date.now(), maxAgeMs = 60 * 60_000): DiskGuardState | null {
  try {
    const raw = JSON.parse(readFileSync(statePath, "utf8")) as Partial<DiskGuardState>;
    if (raw.level !== "ok" && raw.level !== "low" && raw.level !== "critical") return null;
    if (typeof raw.freeBytes !== "number" || typeof raw.checkedAt !== "number" || typeof raw.path !== "string") return null;
    if (now - raw.checkedAt > maxAgeMs) return null;
    return raw as DiskGuardState;
  } catch {
    return null;
  }
}

export interface DiskGuardOptions {
  config: DiskGuardConfig;
  /** The path whose volume is watched (config `diskGuard.path`, else the Tomo home). */
  path: string;
  /** Where the state is published for other processes. */
  statePath: string;
  /** Tell the owner the disk is critically full. Resolves true once told; false or a throw retries next check. */
  notifyCritical: (state: DiskGuardState) => Promise<boolean>;
  readFree?: (path: string) => number | null;
  now?: () => number;
}

let active: DiskGuard | undefined;
function setActive(guard: DiskGuard | undefined): void { active = guard; }

/** The running daemon's disk level, `ok` when no guard runs in this process. */
export function diskPressure(): DiskLevel {
  return active?.level ?? "ok";
}

/** True while heavy optional work should wait (the disk is `low` or `critical`). */
export function diskLowForHeavyWork(): boolean {
  return diskPressure() !== "ok";
}

export class DiskGuard {
  private current: DiskLevel = "ok";
  private lastState: DiskGuardState | null = null;
  private timer: ReturnType<typeof setInterval> | undefined;
  private lastLowWarnAt = 0;
  /** The owner was told about this critical episode; cleared once back to ok. */
  private ownerTold = false;
  private notifying = false;
  private readonly readFree: (path: string) => number | null;
  private readonly now: () => number;

  constructor(private readonly opts: DiskGuardOptions) {
    this.readFree = opts.readFree ?? ((p) => freeBytesAt(p));
    this.now = opts.now ?? Date.now;
  }

  get level(): DiskLevel { return this.current; }
  get state(): DiskGuardState | null { return this.lastState; }

  /** Check now, then every `checkMinutes`; becomes the process's `diskPressure()`. */
  start(): void {
    if (!this.opts.config.enabled) return;
    setActive(this);
    this.check();
    this.timer = setInterval(() => this.check(), this.opts.config.checkMinutes * 60_000);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    if (active === this) setActive(undefined);
  }

  check(): DiskLevel {
    const cfg = this.opts.config;
    const free = this.readFree(this.opts.path);
    if (free === null) {
      log.debug({ path: this.opts.path }, "Disk guard: could not read free space; keeping the last level");
      return this.current;
    }
    const now = this.now();
    const previous = this.current;
    const level = diskLevel(free, cfg);
    this.current = level;
    const state: DiskGuardState = {
      level, freeBytes: free, path: this.opts.path, checkedAt: now,
      lowFreeGB: cfg.lowFreeGB, criticalFreeGB: cfg.criticalFreeGB,
    };
    this.lastState = state;
    const fields = { freeGiB: Number(formatGiB(free)), path: this.opts.path, lowFreeGB: cfg.lowFreeGB, criticalFreeGB: cfg.criticalFreeGB };

    if (level === "ok") {
      if (previous !== "ok") log.info(fields, "Disk space is back above the low-space threshold; deferred work resumes");
      this.ownerTold = false;
      this.lastLowWarnAt = 0;
    } else if (level === "critical" && previous !== "critical") {
      log.error(fields, "Disk space critically low; heavy optional work is deferred");
      this.lastLowWarnAt = now;
    } else if (previous === "ok" || now - this.lastLowWarnAt >= DISK_LOW_REPEAT_MS) {
      log.warn(fields, previous === "ok"
        ? "Disk space low; heavy optional work (backups, archive maintenance) is deferred"
        : "Disk space still low; heavy optional work is still deferred");
      this.lastLowWarnAt = now;
    }

    if (level === "critical" && !this.ownerTold && !this.notifying) {
      this.notifying = true;
      void this.opts.notifyCritical(state).then(
        (told) => { if (told) this.ownerTold = true; },
        (err: unknown) => { log.warn({ err }, "Disk guard: could not tell the owner the disk is almost full"); },
      ).finally(() => { this.notifying = false; });
    }

    this.publish(state);
    return level;
  }

  private publish(state: DiskGuardState): void {
    const tmp = `${this.opts.statePath}.tmp`;
    try {
      mkdirSync(dirname(this.opts.statePath), { recursive: true });
      writeFileSync(tmp, `${JSON.stringify(state)}\n`, { mode: 0o600 });
      renameSync(tmp, this.opts.statePath);
    } catch (err) {
      // On a full disk this is expected; the in-process level and the log still carry it.
      log.debug({ err, path: this.opts.statePath }, "Disk guard: could not write its state file");
    }
  }
}
