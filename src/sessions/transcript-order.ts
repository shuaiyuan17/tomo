import type { SessionMessage } from "./types.js";

/** Ordering helpers for transcript records whose seq or timestamp may be unusable. */

/**
 * Below this a timestamp is corrupt, not ancient (`timestamp: 0`, seconds
 * where milliseconds belong). A lower bound ends a search, so such a value
 * must not read as older than everything.
 */
const MIN_PLAUSIBLE_TIMESTAMP_MS = Date.UTC(2000, 0, 1);

/** Rejects a string seq (`"12" + 1` is `"121"`): both places that hand out the next seq use this. */
export function usableSeq(msg: SessionMessage): number | null {
  return typeof msg.seq === "number" && Number.isFinite(msg.seq) ? msg.seq : null;
}

/** A record's timestamp, or null when it has none we can order by. */
export function usableTimestamp(msg: SessionMessage): number | null {
  return typeof msg.timestamp === "number"
    && Number.isFinite(msg.timestamp)
    && msg.timestamp >= MIN_PLAUSIBLE_TIMESTAMP_MS
    ? msg.timestamp
    : null;
}

/** No usable timestamp sorts oldest: it cannot be interleaved honestly, and dropping it loses history. */
export function orderTimestamp(msg: SessionMessage): number {
  return usableTimestamp(msg) ?? -Infinity;
}

/** Ties by input position. Keys compared, never subtracted: `-Infinity - -Infinity` is NaN. */
export function sortByRecordTime(messages: readonly SessionMessage[]): SessionMessage[] {
  return messages
    .map((msg, index) => ({ msg, index }))
    .sort((a, b) => {
      const ta = orderTimestamp(a.msg);
      const tb = orderTimestamp(b.msg);
      if (ta !== tb) return ta < tb ? -1 : 1;
      return a.index - b.index;
    })
    .map((entry) => entry.msg);
}
