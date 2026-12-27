import { isRecord } from "../is-record.js";
import { KeyedJsonFile } from "./keyed-json-file.js";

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
 * expires. An unreadable file pauses nothing and is never overwritten.
 */
export class PauseStore {
  private readonly file: KeyedJsonFile<PauseEntry>;
  private readonly pauses: Map<string, PauseEntry>;

  constructor(filePath: string | null) {
    this.file = new KeyedJsonFile(filePath, "pauses", isPauseEntry);
    this.pauses = this.file.load();
  }

  /** Asked for every group message, so it also writes again a change whose save failed (throttled). */
  isPaused(rawKey: string, now = Date.now()): boolean {
    this.file.retryUnsaved(this.pauses, now);
    return this.pauses.has(rawKey);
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
    this.file.save(this.pauses, now);
  }

  /** Lift a pause. Returns false if the key wasn't paused. */
  resume(rawKey: string, now = Date.now()): boolean {
    const deleted = this.pauses.delete(rawKey);
    if (deleted) this.file.save(this.pauses, now);
    return deleted;
  }
}
