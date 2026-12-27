import { isRecord } from "../is-record.js";
import { KeyedJsonFile } from "./keyed-json-file.js";
import { isGroupSessionKey } from "./keys.js";

export interface PauseEntry {
  pausedAt: number;
  /** Display name of the group member who sent /pause. */
  pausedBy?: string;
}

function isPauseEntry(value: unknown): value is PauseEntry {
  return isRecord(value) && typeof value.pausedAt === "number"
    && (value.pausedBy === undefined || typeof value.pausedBy === "string");
}

/**
 * /pause state: group keys whose messages are dropped at receipt. Never
 * expires. An unreadable file is never overwritten, and fails closed: which
 * groups were paused is unknown, so every group counts as paused until a
 * `/resume` in it (held in memory only) or a repaired file and a restart.
 */
export class PauseStore {
  private readonly file: KeyedJsonFile<PauseEntry>;
  private readonly pauses: Map<string, PauseEntry>;
  /** Groups `/resume`d while the file is unreadable. */
  private readonly lifted = new Set<string>();

  constructor(readonly filePath: string | null) {
    this.file = new KeyedJsonFile(filePath, "pauses", isPauseEntry);
    this.pauses = this.file.load();
  }

  /** Asked for every group message, so it also writes again a change whose save failed (throttled). */
  isPaused(rawKey: string, now = Date.now()): boolean {
    this.file.retryUnsaved(this.pauses, now);
    if (this.file.isUnreadable()) return isGroupSessionKey(rawKey) && !this.lifted.has(rawKey);
    return this.pauses.has(rawKey);
  }

  /** `pauses.json` exists and could not be read at start: every group counts as paused. */
  isUnreadable(): boolean {
    return this.file.isUnreadable();
  }

  /** The last /pause or /resume is not on disk: it holds only until the daemon restarts. */
  hasUnsaved(): boolean {
    return this.file.hasUnsaved();
  }

  get(rawKey: string): PauseEntry | undefined {
    return this.pauses.get(rawKey);
  }

  pause(rawKey: string, pausedBy?: string, now = Date.now()): void {
    this.pauses.set(rawKey, { pausedAt: now, pausedBy });
    this.lifted.delete(rawKey);
    this.file.save(this.pauses, now);
  }

  /** Lift a pause. Returns false if the key wasn't paused. */
  resume(rawKey: string, now = Date.now()): boolean {
    const paused = this.isPaused(rawKey, now);
    if (this.file.isUnreadable() && paused) this.lifted.add(rawKey);
    const deleted = this.pauses.delete(rawKey);
    if (deleted || paused) this.file.save(this.pauses, now);
    return deleted || paused;
  }
}
