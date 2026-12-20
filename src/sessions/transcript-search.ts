/**
 * Reading a session's transcript back: the substring search behind
 * `recall_conversation` and the CLI (`searchTranscript`), the scored recall
 * (`recallTranscript`) and the compacted-archive search (`searchArchive`).
 * Read-only. SessionStore's public methods forward here.
 */
import { existsSync, statSync } from "node:fs";
import type { SessionMessage } from "./types.js";
import { log } from "../logger.js";
import { textOfContent, type TranscriptEvent } from "./transcript-event.js";
import { readJsonlFileSync, readFirstJsonlRecordSync, iterateJsonlBackwardsSync, type JsonlReadProgress } from "../jsonl.js";
import { usableSeq, usableTimestamp, orderTimestamp } from "./transcript-order.js";
import { RecallScorer } from "./recall-score.js";
import { compactionArchivePath } from "./transcript-names.js";
import type { TranscriptReadFile } from "./store-support.js";

/** What a search needs from SessionStore. */
export interface TranscriptSource {
  /**
   * The key's files in read order, newest first (SessionStore.transcriptReadSet).
   * `listed: false` when the directory could not be listed: only the active
   * file is in `files` then, whatever else is on disk.
   */
  readSet(key: string): { files: TranscriptReadFile[]; hasSidecars: boolean; listed?: boolean };
  /** The key's transcript may not be read yet (LegacyTranscriptMigration.withholdsTranscript). Asked before `readSet`. */
  withheld(key: string): boolean;
}

/** What bounds one scored transcript search (`recallTranscript`). */
export interface RecallScanBudget {
  /** Wall time, in milliseconds. */
  maxMs: number;
  /** Bytes read from the transcript files. */
  maxBytes: number;
  /** Millisecond clock; tests pass their own. Defaults to `performance.now`. */
  now?: () => number;
}

/**
 * The search runs synchronously on the daemon's event loop, so `maxMs` is how
 * long one `recall_conversation` call may hold up everything else. A DM
 * transcript of about 30,000 records scans well within it.
 *
 * Time is the real bound: a transcript grows a megabyte or two a month and
 * scans at about 5 ms per megabyte, so a byte cap near today's size would cut
 * undated searches short first. `maxBytes` is only a backstop, set well past
 * what 300 ms can scan.
 */
export const RECALL_SCAN_BUDGET: Readonly<RecallScanBudget> = { maxMs: 300, maxBytes: 256 * 1024 * 1024 };
const RECALL_CLOCK_EVERY = 64;
/** How far into a file the scan looks for its first record before deciding
 *  whether `toTime` rules the whole file out. */
const RECALL_FILE_PROBE_BYTES = 64 * 1024;

function safeFileSize(path: string): number {
  try {
    return statSync(path).size;
  } catch {
    return 0;
  }
}

interface RecallCandidate {
  msg: SessionMessage;
  fileIndex: number;
  position: number;
}

export interface TranscriptRecallHit {
  msg: SessionMessage;
  score: number;
  /** Index in `msg.content` of the first matched word, for an excerpt around it. */
  matchIndex: number;
}

export interface TranscriptRecall {
  /** The best matches, oldest first. */
  hits: TranscriptRecallHit[];
  /** How many records passed the score filter, before `limit`. */
  matched: number;
  /** Records read inside the scan. */
  scanned: number;
  /** Records too long to score whole: only their beginning was searched
   *  (`RECALL_MAX_SCORED_CHARS`). Absent when there were none. */
  clipped?: number;
  /**
   * Set when the scan ran out of budget before reaching the window's lower
   * bound. `reachedBackTo` is the timestamp of the oldest record it passed, or
   * null when that is unknown or means nothing (a read set that is not in
   * time order).
   */
  stopped?: { reason: "time" | "bytes"; reachedBackTo: number | null };
  /** Bytes the scan read, probes included: what it spent of `maxBytes`. */
  bytesRead?: number;
}

/**
 * Search the transcript by text query, optionally within a seq or time range.
 * Returns the most recent `limit` matches in chronological order: recall
 * almost always wants the latest mentions.
 *
 * Streams newest first with an early exit, continuing into the rotation
 * archives while the limit is not filled. The early exit is sound only while
 * the read set is chronological, that is, has no legacy sidecar (see
 * `transcriptReadSet`); otherwise `searchTranscriptUnordered` runs.
 */
export function searchTranscript(src: TranscriptSource, key: string, opts: {
  query?: string;
  fromSeq?: number;
  toSeq?: number;
  fromTime?: number;
  toTime?: number;
  limit?: number;
}): SessionMessage[] {
  // Withheld like `get()`: until a shared file is quarantined, searching it
  // would search another session's messages.
  if (src.withheld(key)) return [];
  const limit = opts.limit ?? 50;
  const results: SessionMessage[] = [];
  const queryLower = opts.query?.toLowerCase();
  // Sidecars included: a legacy file the migration could not rename is still
  // this key's history.
  const readSet = src.readSet(key);
  if (readSet.hasSidecars) return searchTranscriptUnordered(readSet.files, opts, limit, queryLower);
  const files = readSet.files.map((file) => file.path);

  // Records skipped as unplaceable under a bound, logged once per file rather
  // than per record (every line of a large transcript can be skipped).
  let skipped = 0;
  const noteSkipped = (file: string): void => {
    if (skipped > 0) log.debug({ file, skipped }, "Skipped transcript records that cannot be placed in the search window");
    skipped = 0;
  };

  outer: for (const file of files) {
    for (const msg of iterateJsonlBackwardsSync<SessionMessage>(file)) {
      // Newest to oldest: past the lower bound nothing older can match, but only
      // a record whose position is known may end the scan (`break outer` skips
      // every older archive too). A record that cannot be placed (no seq, no
      // timestamp, a `timestamp: 0` legacy record) is skipped instead. If every
      // record is unplaceable (a pre-seq transcript searched by `fromSeq`, a
      // CLI-only case) the whole family is read to return nothing.
      const seq = usableSeq(msg);
      const time = usableTimestamp(msg);

      if (opts.fromSeq != null) {
        if (seq == null) { skipped++; continue; }
        if (seq < opts.fromSeq) break outer;
      }
      if (opts.fromTime != null) {
        if (time == null) { skipped++; continue; }
        if (time < opts.fromTime) break outer;
      }
      // Upper bounds exclude an unplaceable record rather than coerce it to 0
      // and accept it into every bounded result.
      if (opts.toSeq != null) {
        if (seq == null) { skipped++; continue; }
        if (seq > opts.toSeq) continue;
      }
      if (opts.toTime != null) {
        if (time == null) { skipped++; continue; }
        if (time > opts.toTime) continue;
      }
      // Legacy or hand-edited records may lack string content: skip, don't
      // throw out of a tool call.
      if (typeof msg.content !== "string") continue;
      if (queryLower && !msg.content.toLowerCase().includes(queryLower)) continue;

      results.push(msg);
      if (results.length >= limit) break outer;
    }
    noteSkipped(file);
  }
  // The `break outer` paths leave the current file's count unreported.
  noteSkipped(files[files.length - 1] ?? "");

  return results.reverse();
}

/** `readTranscriptSeqRange`'s answer. */
export interface TranscriptSeqRange {
  /** The records found, oldest first: the newest `limit` of the range at most. */
  records: SessionMessage[];
  /**
   * False when part of the transcript could not be read (withheld, a file
   * that exists and could not be opened or read): `records` may then lack
   * some of the range, and nothing may be concluded from what is missing.
   */
  complete: boolean;
}

/**
 * The records whose seq is in [fromSeq, toSeq], for a reader that must know
 * whether it saw all of them (the runtime hand-off, which records a stretch as
 * told). Unlike `searchTranscript`, which answers "nothing" for a file it
 * cannot open, an unreadable file or unlistable directory makes the answer
 * incomplete.
 *
 * Legacy sidecars are not read: their seqs are another run's. The active file
 * and its rotation archives are in order, so the scan stops at the first
 * record below `fromSeq`. Records with no usable seq or no string content are
 * skipped.
 */
export function readTranscriptSeqRange(src: TranscriptSource, key: string, fromSeq: number, toSeq: number, limit: number): TranscriptSeqRange {
  if (src.withheld(key)) return { records: [], complete: false };
  const records: SessionMessage[] = [];
  const readSet = src.readSet(key);
  // An unlistable directory hides the archives: not the same as having none.
  let complete = readSet.listed !== false;
  if (!complete) log.warn({ key }, "Could not list the transcript's files");
  outer: for (const file of readSet.files) {
    if (file.sidecar) continue;
    const progress: JsonlReadProgress = { bytesRead: 0, maxBytes: Infinity };
    try {
      for (const msg of iterateJsonlBackwardsSync<SessionMessage>(file.path, undefined, progress)) {
        const seq = usableSeq(msg);
        if (seq == null) continue;
        if (seq < fromSeq) break outer;
        if (seq > toSeq || typeof msg.content !== "string") continue;
        records.push(msg);
        if (records.length >= limit) break outer;
      }
    } catch (err) {
      log.warn({ err, file: file.path }, "Could not read a transcript file to the end");
      complete = false;
    }
    if (progress.openFailed) {
      log.warn({ file: file.path }, "Could not open a transcript file");
      complete = false;
    }
  }
  return { records: records.reverse(), complete };
}

/**
 * `searchTranscript` over a read set with a legacy sidecar, whose place in
 * time its filename does not give. So:
 *
 * - No early exit, across files or within one: every record is judged on its
 *   own. A full family scan per search, paid only while a sidecar exists.
 * - The result is ordered by the records' timestamps, not by file: newest first
 *   for the `limit` (ties by file order, then position), then reversed.
 * - Seq bounds apply to the active family only. A sidecar's seqs are another
 *   run's and not comparable, so `fromSeq`/`toSeq` are ignored for its records
 *   (they stay in the result). Time bounds apply everywhere.
 */
function searchTranscriptUnordered(
  files: readonly TranscriptReadFile[],
  opts: { query?: string; fromSeq?: number; toSeq?: number; fromTime?: number; toTime?: number },
  limit: number,
  queryLower: string | undefined,
): SessionMessage[] {
  const hits: { msg: SessionMessage; fileIndex: number; position: number }[] = [];
  for (let fileIndex = 0; fileIndex < files.length; fileIndex++) {
    const { path, sidecar } = files[fileIndex];
    let skipped = 0;
    let position = 0;
    for (const msg of iterateJsonlBackwardsSync<SessionMessage>(path)) {
      position++;
      const seq = usableSeq(msg);
      const time = usableTimestamp(msg);
      // A record that cannot be placed under a requested bound is skipped, as
      // on the ordered path.
      if (!sidecar && opts.fromSeq != null) {
        if (seq == null) { skipped++; continue; }
        if (seq < opts.fromSeq) continue;
      }
      if (!sidecar && opts.toSeq != null) {
        if (seq == null) { skipped++; continue; }
        if (seq > opts.toSeq) continue;
      }
      if (opts.fromTime != null) {
        if (time == null) { skipped++; continue; }
        if (time < opts.fromTime) continue;
      }
      if (opts.toTime != null) {
        if (time == null) { skipped++; continue; }
        if (time > opts.toTime) continue;
      }
      if (typeof msg.content !== "string") continue;
      if (queryLower && !msg.content.toLowerCase().includes(queryLower)) continue;
      hits.push({ msg, fileIndex, position });
    }
    if (skipped > 0) {
      log.debug({ file: path, skipped }, "Skipped transcript records that cannot be placed in the search window");
    }
  }

  hits.sort((a, b) => {
    const ta = orderTimestamp(a.msg);
    const tb = orderTimestamp(b.msg);
    if (ta !== tb) return ta < tb ? 1 : -1;
    if (a.fileIndex !== b.fileIndex) return a.fileIndex - b.fileIndex;
    return a.position - b.position;
  });

  // No dedupe. A sidecar preserved from an interrupted rotation can hold the
  // same record as an archive, for good (sidecars are never rewritten). But
  // the only key is the record's content, and two senders' identical messages
  // in the same millisecond (a group's "ok") look exactly like one record read
  // twice. Showing a preserved duplicate is harmless; dropping someone's
  // message is not.
  return hits.slice(0, limit).map((hit) => hit.msg).reverse();
}

/**
 * Scored search of the transcript: `recall_conversation` with a query.
 *
 * Scores every record in the window against each phrasing in `queries` (see
 * recall-score.ts) and keeps the best `limit`. A word weighs by its rarity
 * among the records scanned, so there is no early exit on `limit`.
 *
 * The read is synchronous on the daemon's event loop, so it stops at the
 * window's lower bound or when `budget` (wall time or bytes) runs out, and
 * `stopped` says how far back it got. The caller reports that rather than
 * present a partial scan as the whole history.
 *
 * `toTime` (`before`) saves reading only per file: a file that starts after it
 * is skipped, but inside a file the scan runs from the newest record and is
 * charged for what it passes. A retry from where the last scan stopped gets
 * further only while that part of the file fits the budget; when it does not,
 * `stopped.reachedBackTo` stays above `toTime` and the caller says that part
 * of history is out of reach.
 *
 * Window rules are `searchTranscript`'s. With a legacy sidecar in the read
 * set, only the budget ends the scan, and the result is ordered by the
 * records' timestamps.
 */
export function recallTranscript(src: TranscriptSource, key: string, opts: {
  queries: readonly string[];
  fromTime?: number;
  toTime?: number;
  limit?: number;
  budget?: Partial<RecallScanBudget>;
}): TranscriptRecall {
  const scorer = new RecallScorer<RecallCandidate>(opts.queries);
  // Withheld like `searchTranscript`.
  if (scorer.isEmpty || src.withheld(key)) return { hits: [], matched: 0, scanned: 0 };
  const limit = opts.limit ?? 50;
  const budget = { ...RECALL_SCAN_BUDGET, ...opts.budget };
  const now = budget.now ?? (() => performance.now());
  const startedAt = now();
  const progress: JsonlReadProgress = {
    bytesRead: 0,
    maxBytes: budget.maxBytes,
    outOfTime: () => now() - startedAt > budget.maxMs,
  };
  const readSet = src.readSet(key);
  const ordered = !readSet.hasSidecars;

  let scanned = 0;
  let stopped: TranscriptRecall["stopped"];
  // The oldest placeable record the scan has passed: how far back it got.
  let reachedBackTo: number | null = null;
  const exhausted = (): "time" | "bytes" | null => {
    if (progress.timedOut) return "time";
    if (progress.bytesRead > budget.maxBytes) return "bytes";
    // The clock is read once per few records: a search of tens of thousands
    // of short records should not spend its budget asking the time.
    if (scanned % RECALL_CLOCK_EVERY === 0 && now() - startedAt > budget.maxMs) return "time";
    return null;
  };

  outer: for (let fileIndex = 0; fileIndex < readSet.files.length; fileIndex++) {
    const { path } = readSet.files[fileIndex];
    // A file that begins after the window's upper bound holds nothing in it and
    // is not read, so `before` can reach history a scan from the newest record
    // would run out of budget before touching. Only a known first-record time
    // decides.
    if (ordered && opts.toTime != null) {
      // The probes are charged too: a long run of skipped files must not
      // outspend the budget.
      const reason = progress.bytesRead > budget.maxBytes ? "bytes" : now() - startedAt > budget.maxMs ? "time" : null;
      if (reason) {
        stopped = { reason, reachedBackTo };
        break;
      }
      // A file whose first record is not within the probe is read like any
      // other.
      const first = readFirstJsonlRecordSync<SessionMessage>(path, RECALL_FILE_PROBE_BYTES);
      progress.bytesRead += Math.min(RECALL_FILE_PROBE_BYTES, safeFileSize(path));
      const firstTime = first ? usableTimestamp(first) : null;
      if (firstTime != null && firstTime > opts.toTime) continue;
    }
    let position = 0;
    let skipped = 0;
    for (const msg of iterateJsonlBackwardsSync<SessionMessage>(path, undefined, progress)) {
      position++;
      const time = usableTimestamp(msg);
      const belowWindow = opts.fromTime != null && time != null && time < opts.fromTime;
      // Reaching the lower bound is the scan finishing, so it is tested before
      // the budget: a complete scan is not reported as cut short.
      if (belowWindow && ordered) break outer;
      const reason = exhausted();
      if (reason) {
        stopped = { reason, reachedBackTo: ordered ? reachedBackTo : null };
        if (skipped > 0) log.debug({ file: path, skipped }, "Skipped transcript records that cannot be placed in the search window");
        break outer;
      }
      scanned++;
      if (belowWindow) continue;
      if (time != null) reachedBackTo = time;
      if ((opts.fromTime != null || opts.toTime != null) && time == null) { skipped++; continue; }
      if (opts.toTime != null && time != null && time > opts.toTime) continue;
      if (typeof msg.content !== "string") continue;
      scorer.observe({ msg, fileIndex, position }, msg.content);
    }
    if (skipped > 0) log.debug({ file: path, skipped }, "Skipped transcript records that cannot be placed in the search window");
    // The reader itself stopped at the budget, inside a line too long to yield
    // or a run of lines that do not parse.
    if (progress.cutShort) {
      stopped = { reason: progress.timedOut ? "time" : "bytes", reachedBackTo: ordered ? reachedBackTo : null };
      break;
    }
  }

  // Newest first: read order in a chronological read set; with a sidecar, the
  // records' timestamps, ties by file then position.
  const newestFirst = (a: RecallCandidate, b: RecallCandidate): number => {
    if (!ordered) {
      const ta = orderTimestamp(a.msg);
      const tb = orderTimestamp(b.msg);
      if (ta !== tb) return ta < tb ? 1 : -1;
    }
    if (a.fileIndex !== b.fileIndex) return a.fileIndex - b.fileIndex;
    return a.position - b.position;
  };
  const { hits, matched } = scorer.results(limit, newestFirst);
  return {
    hits: hits.map((hit) => ({ msg: hit.item.msg, score: hit.score, matchIndex: hit.matchIndex })),
    matched,
    scanned,
    ...(scorer.clippedMessages > 0 ? { clipped: scorer.clippedMessages } : {}),
    ...(stopped ? { stopped } : {}),
    bytesRead: progress.bytesRead,
  };
}

/** Search a compaction archive (SDK events) by SDK session id. */
export function searchArchive(dir: string, sdkSessionId: string, opts: {
  query?: string;
  limit?: number;
}): SessionMessage[] {
  const archivePath = compactionArchivePath(dir, sdkSessionId);
  if (!existsSync(archivePath)) return [];

  const limit = opts.limit ?? 50;
  const results: SessionMessage[] = [];
  const queryLower = opts.query?.toLowerCase();

  for (const event of readJsonlFileSync<TranscriptEvent>(archivePath)) {
    try {
      if (event.type !== "user" && event.type !== "assistant") continue;

      const msg = event.message;
      if (!msg) continue;

      const text = textOfContent(msg.content, " ", { missing: "empty", nonString: "stringify" }).trim();
      if (!text) continue;

      if (queryLower && !text.toLowerCase().includes(queryLower)) continue;

      const ts = event.timestamp ? new Date(event.timestamp).getTime() : 0;
      results.push({
        role: msg.role === "assistant" ? "assistant" : "user",
        content: text,
        channel: "archive",
        timestamp: ts,
      });

      if (results.length >= limit) break;
    } catch {
      // Skip malformed lines
    }
  }

  return results;
}
