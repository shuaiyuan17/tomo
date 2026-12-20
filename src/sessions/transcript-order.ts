import type { SessionMessage } from "./types.js";

/** Ordering helpers for transcript records whose seq or timestamp may be unusable. */

/**
 * The oldest timestamp a real transcript record can carry. Tomo did not exist
 * before this, so anything below it is corrupt rather than ancient: a
 * `timestamp: 0` legacy record, a negative value, or a seconds-precision epoch
 * written where milliseconds were expected (1_700_000_000 is 1970-01-20).
 *
 * searchTranscript's lower bounds end the scan, so reading such a value as
 * "older than everything" would truncate a whole recall.
 */
const MIN_PLAUSIBLE_TIMESTAMP_MS = Date.UTC(2000, 0, 1);

/**
 * A record's seq, or null when it has none we can order by.
 *
 * Anything that orders by seq must reject a string seq (`"12" + 1` is
 * `"121"`), so both places that decide the next seq to hand out
 * (`getLastSeq`'s tail scan and its archive fallback) use this.
 * `isAfterMessage` is more lenient: it accepts any non-null seq.
 */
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

/**
 * The instant a record is ordered by when a read set mixes files whose relative
 * order cannot be inferred from their names (see `transcriptReadSet`).
 *
 * A record with no usable timestamp sorts as older than every placeable one:
 * it cannot be interleaved honestly, and dropping it would lose history. Ties
 * (a whole run of undated records too) are broken by file order, so the result
 * is deterministic.
 */
export function orderTimestamp(msg: SessionMessage): number {
  return usableTimestamp(msg) ?? -Infinity;
}

/**
 * Sort records oldest-first by their own timestamps, ties by their position in
 * the input.
 *
 * Ties are broken by index, and the keys are compared, never subtracted:
 * `-Infinity - -Infinity` is `NaN`, which makes a comparator inconsistent and
 * the result unspecified.
 */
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
