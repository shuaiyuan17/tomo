import { isRecord } from "../is-record.js";
import { KeyedJsonFile, type UnsavedReason } from "./keyed-json-file.js";

export interface SummonEntry {
  /** Lowercased identity name whose dm: session owns the group. */
  identity: string;
  summonedAt: number;
  /** Last time a message from the summoned group was routed. Drives expiry. */
  lastActivityAt: number;
}

function isSummonEntry(value: unknown): value is SummonEntry {
  return isRecord(value) && typeof value.identity === "string" && value.identity !== ""
    && typeof value.summonedAt === "number" && typeof value.lastActivityAt === "number";
}

const DEFAULT_SUMMON_EXPIRY_MS = 60 * 60 * 1000;

/** Expiry is hour-grained, so a disk write per message buys nothing. */
const TOUCH_PERSIST_INTERVAL_MS = 60_000;

/**
 * /summon state: group → `dm:` routing overrides, lapsing after `expiryMs` of
 * group inactivity (checked lazily). An unknown summon routes nothing: an
 * unreadable file summons no group and is never overwritten. `isUnreadable`
 * lets the daemon treat the owner's session as one a group may be summoned into.
 */
export class SummonStore {
  private readonly file: KeyedJsonFile<SummonEntry>;
  private readonly summons: Map<string, SummonEntry>;
  private lastPersistedTouch = new Map<string, number>();

  constructor(
    filePath: string | null,
    /** Expire after this much group inactivity. <= 0 disables expiry. */
    private readonly expiryMs: number = DEFAULT_SUMMON_EXPIRY_MS,
  ) {
    this.file = new KeyedJsonFile(filePath, "summons", isSummonEntry);
    this.summons = this.file.load();
  }

  /** The summons file exists and could not be read: which groups were summoned is unknown. */
  isUnreadable(): boolean {
    return this.file.isUnreadable();
  }

  /** The last summons change is not on disk: it holds only until the daemon restarts. */
  hasUnsaved(): boolean {
    return this.file.hasUnsaved();
  }

  unsavedReason(): UnsavedReason | undefined {
    return this.file.unsavedReason();
  }

  /**
   * Active entry under `entry`, or a just-lapsed one under `expired` (removed
   * as a side effect). Asked for every group message, so it also writes again
   * a change whose save failed (throttled): a dismissed group's own messages
   * carry its dismissal to disk.
   */
  get(rawKey: string, now = Date.now()): { entry?: SummonEntry; expired?: SummonEntry } {
    this.file.retryUnsaved(this.summons, now);
    const entry = this.summons.get(rawKey);
    if (!entry) return {};
    if (this.expiryMs > 0 && now - entry.lastActivityAt > this.expiryMs) {
      this.summons.delete(rawKey);
      this.file.save(this.summons, now);
      return { expired: entry };
    }
    return { entry };
  }

  /** Every stored group key, lapsed ones included; `get` tells (and acts on) which have lapsed. */
  keys(): string[] {
    return [...this.summons.keys()];
  }

  set(rawKey: string, identity: string, now = Date.now()): void {
    this.summons.set(rawKey, { identity, summonedAt: now, lastActivityAt: now });
    this.file.save(this.summons, now);
  }

  delete(rawKey: string, now = Date.now()): boolean {
    const deleted = this.summons.delete(rawKey);
    if (deleted) this.file.save(this.summons, now);
    return deleted;
  }

  /** Record group activity (resets the expiry clock). Throttles disk writes. */
  touch(rawKey: string, now = Date.now()): void {
    const entry = this.summons.get(rawKey);
    if (!entry) return;
    entry.lastActivityAt = now;
    const lastPersisted = this.lastPersistedTouch.get(rawKey) ?? 0;
    if (now - lastPersisted >= TOUCH_PERSIST_INTERVAL_MS) {
      this.lastPersistedTouch.set(rawKey, now);
      this.file.save(this.summons, now);
    }
  }
}
