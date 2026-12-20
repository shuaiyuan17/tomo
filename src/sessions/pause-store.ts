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
 * /pause state: the raw group keys whose inbound messages are dropped at
 * receipt, before any session, batcher or transcript sees them. Survives
 * restarts and never expires; only /resume lifts a pause. A null filePath
 * keeps the store in memory (tests).
 *
 * A pauses file that cannot be read pauses nothing and is never overwritten
 * (`KeyedJsonFile`); a /pause or /resume still takes effect until the daemon
 * restarts.
 */
export class PauseStore {
  private readonly file: KeyedJsonFile<PauseEntry>;
  private readonly pauses: Map<string, PauseEntry>;

  constructor(filePath: string | null) {
    this.file = new KeyedJsonFile(filePath, "pauses", isPauseEntry);
    this.pauses = this.file.load();
  }

  isPaused(rawKey: string): boolean {
    return this.pauses.has(rawKey);
  }

  get(rawKey: string): PauseEntry | undefined {
    return this.pauses.get(rawKey);
  }

  pause(rawKey: string, pausedBy?: string, now = Date.now()): void {
    this.pauses.set(rawKey, { pausedAt: now, pausedBy });
    this.file.save(this.pauses);
  }

  /** Lift a pause. Returns false if the key wasn't paused. */
  resume(rawKey: string): boolean {
    const deleted = this.pauses.delete(rawKey);
    if (deleted) this.file.save(this.pauses);
    return deleted;
  }
}
