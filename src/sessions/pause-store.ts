import { isRecord } from "../is-record.js";
import { KeyedJsonFile, type UnsavedReason } from "./keyed-json-file.js";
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
 * What is known of a key's pause: `unknown` while the file could not be read
 * (it is read once, at construction, so this holds for the whole run) for a
 * group not `/resume`d in memory since.
 */
export type PauseState = "paused" | "unknown" | "clear";

/**
 * /pause state: group keys whose messages are dropped at receipt. Never
 * expires. An unreadable file is never overwritten, and fails closed: which
 * groups were paused is unknown, so no group is answered until a `/resume` in
 * it (held in memory only) or a repaired file and a restart. Work accepted
 * before the start is not dropped for an unknown pause (`state`): it waits for
 * a start that can read the file.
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

  /** Paused, or not known not to be: nothing is answered there. Asked for every group message, so it also writes again a change whose save failed (throttled). */
  isPaused(rawKey: string, now = Date.now()): boolean {
    return this.state(rawKey, now) !== "clear";
  }

  /** For work accepted before now: only `paused` may drop it; `unknown` holds it for a start that can read the file. */
  state(rawKey: string, now = Date.now()): PauseState {
    this.file.retryUnsaved(this.pauses, now);
    if (this.pauses.has(rawKey)) return "paused";
    return this.file.isUnreadable() && isGroupSessionKey(rawKey) && !this.lifted.has(rawKey) ? "unknown" : "clear";
  }

  /** `pauses.json` exists and could not be read at start: every group counts as paused. */
  isUnreadable(): boolean {
    return this.file.isUnreadable();
  }

  /** The last /pause or /resume is not on disk: it holds only until the daemon restarts. */
  hasUnsaved(): boolean {
    return this.file.hasUnsaved();
  }

  unsavedReason(): UnsavedReason | undefined {
    return this.file.unsavedReason();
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
