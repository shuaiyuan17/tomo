import { mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import { isEnoent, writeJsonAtomicSync } from "../fs-utils.js";
import { log } from "../logger.js";

const IMESSAGE_DEDUPE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const DEFAULT_MAX_ENTRIES = 50_000;

interface DedupeEntry {
  guid: string;
  seenAt: number;
}

interface DedupeFile {
  version: 1;
  entries: DedupeEntry[];
}

interface DedupeOptions {
  ttlMs?: number;
  maxEntries?: number;
}

/**
 * Persistent inbound GUID cache for replayed chat.db message rows, a second
 * layer behind the imsg channel's rowid cursor. It is persisted because the
 * source can re-emit an old row after either side restarts.
 *
 * Unreadable is not empty: a file that exists and cannot be read or parsed is
 * never written over (it holds the GUIDs a replay must not deliver twice). The
 * store then works from memory until the next start.
 */
export class MessageGuidDedupeStore {
  private entries = new Map<string, number>();
  private readonly ttlMs: number;
  private readonly maxEntries: number;
  private warnedPersistenceFailure = false;
  private unreadable = false;

  constructor(
    private readonly filePath: string | null,
    options: DedupeOptions = {},
  ) {
    this.ttlMs = options.ttlMs ?? IMESSAGE_DEDUPE_TTL_MS;
    this.maxEntries = options.maxEntries ?? DEFAULT_MAX_ENTRIES;
    this.load();
  }

  /** Returns true when this GUID is already inside the replay window. */
  checkAndRecord(guid: string, now = Date.now()): boolean {
    this.prune(now);
    if (this.entries.has(guid)) return true;

    this.entries.set(guid, now);
    this.prune(now);
    this.persist();
    return false;
  }

  /**
   * Membership check with no side effect beyond TTL pruning. An at-least-once
   * consumer checks before dispatch and calls `record()` only after a
   * successful hand-off: recording first and then crashing mid-dispatch would
   * drop the message on replay.
   */
  has(guid: string, now = Date.now()): boolean {
    this.prune(now);
    return this.entries.has(guid);
  }

  /** Idempotent. */
  record(guid: string, now = Date.now()): void {
    if (this.entries.has(guid)) return;
    this.entries.set(guid, now);
    this.prune(now);
    this.persist();
  }

  private prune(now: number): void {
    const cutoff = now - this.ttlMs;
    for (const [guid, seenAt] of this.entries) {
      if (seenAt < cutoff) this.entries.delete(guid);
    }

    if (this.entries.size <= this.maxEntries) return;
    const oldest = [...this.entries.entries()]
      .sort((a, b) => a[1] - b[1])
      .slice(0, this.entries.size - this.maxEntries);
    for (const [guid] of oldest) this.entries.delete(guid);
  }

  private load(): void {
    if (!this.filePath) return;
    let text: string;
    try {
      text = readFileSync(this.filePath, "utf-8");
    } catch (err) {
      if (!isEnoent(err)) this.markUnreadable(err);
      return;
    }
    try {
      const data = JSON.parse(text) as Partial<DedupeFile>;
      if (data.version !== 1 || !Array.isArray(data.entries)) throw new Error("unsupported dedupe file");
      for (const entry of data.entries) {
        if (!entry || typeof entry.guid !== "string" || !entry.guid || !Number.isFinite(entry.seenAt)) continue;
        this.entries.set(entry.guid, entry.seenAt);
      }
    } catch (err) {
      this.markUnreadable(err);
    }
  }

  private markUnreadable(err: unknown): void {
    this.unreadable = true;
    log.warn({ err, file: this.filePath }, "Could not read the iMessage dedupe file; using memory only until the next start, and the file is not written over");
  }

  private persist(): void {
    if (!this.filePath || this.unreadable) return;
    try {
      mkdirSync(dirname(this.filePath), { recursive: true });
      const data: DedupeFile = {
        version: 1,
        entries: [...this.entries].map(([guid, seenAt]) => ({ guid, seenAt })),
      };
      writeJsonAtomicSync(this.filePath, data);
      this.warnedPersistenceFailure = false;
    } catch (err) {
      if (!this.warnedPersistenceFailure) {
        log.warn({ err, file: this.filePath }, "Could not persist iMessage dedupe file; using memory only");
        this.warnedPersistenceFailure = true;
      }
    }
  }
}
