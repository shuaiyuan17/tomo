import { isRecord } from "../is-record.js";
import { KeyedJsonFile } from "./keyed-json-file.js";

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

/** A key's activity touch is persisted at most this often. Every message
 *  updates lastActivityAt in memory; expiry is hour-grained, so a disk write
 *  per message buys nothing. */
const TOUCH_PERSIST_INTERVAL_MS = 60_000;

/**
 * /summon state: group → dm:<identity> routing overrides. Survives restarts.
 * An entry lapses after `expiryMs` of group inactivity, checked lazily on the
 * next access (there is no timer). A null filePath keeps the store in memory
 * (tests).
 *
 * A summon routes a group into the owner's private session, so an unknown one
 * routes nothing: a summons file that cannot be read summons no group and is
 * never overwritten (`KeyedJsonFile`), and a row of the wrong shape is no
 * summon. `isUnreadable` lets the daemon treat the owner's session as one a
 * group may have been summoned into.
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

  /** Active entry under `entry`, or a just-lapsed one under `expired` (removed as a side effect). */
  get(rawKey: string, now = Date.now()): { entry?: SummonEntry; expired?: SummonEntry } {
    const entry = this.summons.get(rawKey);
    if (!entry) return {};
    if (this.expiryMs > 0 && now - entry.lastActivityAt > this.expiryMs) {
      this.summons.delete(rawKey);
      this.file.save(this.summons);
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
    this.file.save(this.summons);
  }

  delete(rawKey: string): boolean {
    const deleted = this.summons.delete(rawKey);
    if (deleted) this.file.save(this.summons);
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
      this.file.save(this.summons);
    }
  }
}
