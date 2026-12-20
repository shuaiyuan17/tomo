import { mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { isEnoent, writeJsonAtomicSync } from "./fs-utils.js";
import { log } from "./logger.js";

/**
 * Telegram DMs ignored as not the owner's, so `tomo status` and `doctor` can
 * point at a mistyped owner ID instead of a bot that never answers. A private
 * chat's id there is the sender's user ID.
 */
export interface IgnoredDm { id: string; lastSeenAt: number }
export interface IgnoredDms { telegram: IgnoredDm[] }

const KEEP = 3;

export function ignoredDmsPath(tomoHome: string): string {
  return join(tomoHome, "data", "ignored-dms.json");
}

/** Throws on unreadable or malformed text. */
function parseIgnoredDms(text: string): IgnoredDms {
  const parsed = JSON.parse(text) as Partial<IgnoredDms> | null;
  const list = parsed?.telegram;
  const valid = (e: unknown): e is IgnoredDm => typeof (e as IgnoredDm)?.id === "string" && typeof (e as IgnoredDm).lastSeenAt === "number";
  if (!Array.isArray(list) || !list.every(valid)) throw new Error("ignored-dms.json is not in the expected shape");
  return { telegram: list.slice(0, KEEP) };
}

export function readIgnoredDms(path: string): IgnoredDms {
  try {
    return parseIgnoredDms(readFileSync(path, "utf8"));
  } catch {
    return { telegram: [] };
  }
}

/**
 * At most one write a minute (plus a trailing one); owner-only mode (full user
 * IDs). An existing file that cannot be read is left alone and never written.
 */
export class IgnoredDmRecorder {
  private entries: IgnoredDm[] = [];
  private readonly writable: boolean;
  private lastWriteAt = -Infinity;
  private timer: ReturnType<typeof setTimeout> | null = null;

  constructor(
    private readonly path: string,
    private readonly now: () => number = Date.now,
    private readonly minIntervalMs = 60_000,
  ) {
    let writable = true;
    try {
      this.entries = parseIgnoredDms(readFileSync(path, "utf8")).telegram;
    } catch (err) {
      if (!isEnoent(err)) writable = false;
    }
    this.writable = writable;
  }

  record(channel: string, chatId: string, at: number): void {
    if (!this.writable || channel !== "telegram" || !/^\d+$/.test(chatId)) return;
    this.entries = [{ id: chatId, lastSeenAt: at }, ...this.entries.filter((e) => e.id !== chatId)].slice(0, KEEP);
    const wait = this.lastWriteAt + this.minIntervalMs - this.now();
    if (wait <= 0) { this.flush(); return; }
    if (this.timer) return;
    this.timer = setTimeout(() => { this.timer = null; this.flush(); }, wait);
    this.timer.unref?.();
  }

  /** Write what the trailing timer still holds (daemon shutdown). */
  flushPending(): void {
    if (!this.timer) return;
    clearTimeout(this.timer);
    this.timer = null;
    this.flush();
  }

  /** Write now (tests; the trailing timer). */
  flush(): void {
    this.lastWriteAt = this.now();
    try {
      mkdirSync(dirname(this.path), { recursive: true });
      writeJsonAtomicSync(this.path, { telegram: this.entries }, { mode: 0o600 });
    } catch (err) {
      log.debug({ err }, "Could not record an ignored DM for tomo status");
    }
  }
}

/** Ignored senders worth showing: seen in the last day. */
export function recentIgnoredTelegramDms(dms: IgnoredDms, now: number): IgnoredDm[] {
  return dms.telegram.filter((e) => now - e.lastSeenAt < 24 * 3_600_000);
}

/** One line for status/doctor: who wrote, and what to do if it was the owner. */
export function describeIgnoredTelegramDms(recent: readonly IgnoredDm[]): { detail: string; fix: string } | null {
  if (recent.length === 0) return null;
  const ids = recent.map((e) => e.id);
  return {
    detail: `ignored DMs from Telegram user ID ${ids.join(", ")} (not the owner)`,
    fix: `If that was you, your Telegram user ID is ${ids[0]}${ids.length > 1 ? " (or one of the others)" : ""}: set it in \`tomo config\` → Owner, then \`tomo restart\``,
  };
}
