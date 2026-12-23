/** Reading a transcript back: substring search, scored recall and the compacted-archive search. Read-only. */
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
  /** Read order, newest first. `listed: false`: the directory could not be listed and only the active file is here. */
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
 * The scan is synchronous on the daemon's event loop, so `maxMs` is how long
 * one call may hold up everything else. Time is the real bound (about 5 ms per
 * megabyte); `maxBytes` is only a backstop well past what 300 ms can scan.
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
  /** Out of budget before the window's lower bound. `reachedBackTo`: the oldest record passed, null when unknown or the set is unordered. */
  stopped?: { reason: "time" | "bytes"; reachedBackTo: number | null };
  /** Bytes the scan read, probes included: what it spent of `maxBytes`. */
  bytesRead?: number;
}

/**
 * The most recent `limit` matches, in chronological order. Streams newest
 * first with an early exit, which is sound only without a legacy sidecar;
 * otherwise `searchTranscriptUnordered` runs.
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
      // Only a record whose position is known may end the scan (`break outer`
      // skips older archives too); an unplaceable one (no seq, no timestamp,
      // `timestamp: 0`) is skipped.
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
  /** False when part could not be read: nothing may be concluded from what is missing. */
  complete: boolean;
}

/**
 * For a reader that must know whether it saw every record (the runtime
 * hand-off): unlike `searchTranscript`, an unreadable file or unlistable
 * directory makes the answer incomplete. Sidecars are not read (another seq
 * run), so the ordered scan stops at the first record below `fromSeq`.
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
 * With a legacy sidecar the filename gives no place in time: no early exit,
 * results ordered by timestamp, and seq bounds ignored for sidecar records
 * (another seq run); time bounds apply everywhere.
 */
function searchTranscriptUnordered(
  files: readonly TranscriptReadFile[],
  opts: { query?: string; fromSeq?: number; toSeq?: number; fromTime?: number; toTime?: number },
  limit: number,
  queryLower: string | undefined,
): SessionMessage[] {
  const hits: { msg: SessionMessage; fileIndex: number; position: number }[] = [];
  for (const [fileIndex, { path, sidecar }] of files.entries()) {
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

  // No dedupe: two senders' identical messages in the same millisecond look
  // exactly like one record read twice. A duplicate is harmless; dropping a
  // message is not.
  return hits.slice(0, limit).map((hit) => hit.msg).reverse();
}

/**
 * Scored search (recall-score.ts) over the window, best `limit` kept. Weights
 * come from every record scanned, so there is no early exit on `limit`; the
 * scan stops at the lower bound or when `budget` runs out, and `stopped` says
 * how far back it got so the caller never presents a partial scan as the
 * whole history. `toTime` skips only whole files that start after it.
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
  const clock = { now, startedAt: now() };
  const readSet = src.readSet(key);
  const ordered = !readSet.hasSidecars;
  const scan = new RecallScan(scorer, budget, clock, ordered, opts);
  for (const [fileIndex, { path }] of readSet.files.entries()) {
    if (!scan.file(fileIndex, path)) break;
  }
  const { hits, matched } = scorer.results(limit, newestFirst(ordered));
  return {
    hits: hits.map((hit) => ({ msg: hit.item.msg, score: hit.score, matchIndex: hit.matchIndex })),
    matched,
    scanned: scan.scanned,
    ...(scorer.clippedMessages > 0 ? { clipped: scorer.clippedMessages } : {}),
    ...(scan.stopped ? { stopped: scan.stopped } : {}),
    bytesRead: scan.progress.bytesRead,
  };
}

/**
 * Newest first: read order in a chronological read set; with a sidecar, the
 * records' timestamps, ties by file then position.
 */
function newestFirst(ordered: boolean): (a: RecallCandidate, b: RecallCandidate) => number {
  return (a, b) => {
    if (!ordered) {
      const ta = orderTimestamp(a.msg);
      const tb = orderTimestamp(b.msg);
      if (ta !== tb) return ta < tb ? 1 : -1;
    }
    if (a.fileIndex !== b.fileIndex) return a.fileIndex - b.fileIndex;
    return a.position - b.position;
  };
}

/** One recall scan across a read set, newest file first: what it scored, how far back it got, and why it stopped. */
class RecallScan {
  scanned = 0;
  stopped: TranscriptRecall["stopped"];
  readonly progress: JsonlReadProgress;
  /** The oldest placeable record the scan has passed: how far back it got. */
  private reachedBackTo: number | null = null;
  private readonly now: () => number;
  private readonly startedAt: number;

  /** `clock`: started before the read set was listed, which the budget counts too. */
  constructor(private readonly scorer: RecallScorer<RecallCandidate>, private readonly budget: RecallScanBudget,
    clock: { now: () => number; startedAt: number }, private readonly ordered: boolean, private readonly window: { fromTime?: number; toTime?: number }) {
    const { now, startedAt } = clock;
    this.now = now;
    this.startedAt = startedAt;
    this.progress = { bytesRead: 0, maxBytes: budget.maxBytes, outOfTime: () => now() - startedAt > budget.maxMs };
  }

  private exhausted(): "time" | "bytes" | null {
    if (this.progress.timedOut) return "time";
    if (this.progress.bytesRead > this.budget.maxBytes) return "bytes";
    // The clock is read once per few records: a search of tens of thousands
    // of short records should not spend its budget asking the time.
    if (this.scanned % RECALL_CLOCK_EVERY === 0 && this.now() - this.startedAt > this.budget.maxMs) return "time";
    return null;
  }

  /** How far back to report: only a chronological read set can say. */
  private backTo(): number | null { return this.ordered ? this.reachedBackTo : null; }

  /** Scans one file; false when the scan is over (the lower bound reached, or the budget spent). */
  file(fileIndex: number, path: string): boolean {
    // A file beginning after the window is not read, so `before` can reach
    // history a scan from the newest record would run out of budget for.
    if (this.ordered && this.window.toTime != null) {
      const probe = this.probe(path, this.window.toTime);
      if (probe === "stop") return false;
      if (probe === "skip") return true;
    }
    const { fromTime, toTime } = this.window;
    let position = 0;
    let skipped = 0;
    for (const msg of iterateJsonlBackwardsSync<SessionMessage>(path, undefined, this.progress)) {
      position++;
      const time = usableTimestamp(msg);
      const belowWindow = fromTime != null && time != null && time < fromTime;
      // Reaching the lower bound is the scan finishing, so it is tested before
      // the budget: a complete scan is not reported as cut short.
      if (belowWindow && this.ordered) return false;
      const reason = this.exhausted();
      if (reason) {
        this.stopped = { reason, reachedBackTo: this.backTo() };
        if (skipped > 0) log.debug({ file: path, skipped }, "Skipped transcript records that cannot be placed in the search window");
        return false;
      }
      this.scanned++;
      if (belowWindow) continue;
      if (time != null) this.reachedBackTo = time;
      if ((fromTime != null || toTime != null) && time == null) { skipped++; continue; }
      if (toTime != null && time != null && time > toTime) continue;
      if (typeof msg.content !== "string") continue;
      this.scorer.observe({ msg, fileIndex, position }, msg.content);
    }
    if (skipped > 0) log.debug({ file: path, skipped }, "Skipped transcript records that cannot be placed in the search window");
    // The reader itself stopped at the budget, inside a line too long to yield
    // or a run of lines that do not parse.
    if (this.progress.cutShort) {
      this.stopped = { reason: this.progress.timedOut ? "time" : "bytes", reachedBackTo: this.backTo() };
      return false;
    }
    return true;
  }

  /** Reads a file's first record: "skip" when it begins after `toTime`, "stop" when the budget is spent first. */
  private probe(path: string, toTime: number): "skip" | "stop" | "read" {
    // The probes are charged too: a long run of skipped files must not
    // outspend the budget.
    const reason = this.progress.bytesRead > this.budget.maxBytes ? "bytes" : this.now() - this.startedAt > this.budget.maxMs ? "time" : null;
    if (reason) {
      this.stopped = { reason, reachedBackTo: this.reachedBackTo };
      return "stop";
    }
    // A file whose first record is not within the probe is read like any
    // other.
    const first = readFirstJsonlRecordSync<SessionMessage>(path, RECALL_FILE_PROBE_BYTES);
    this.progress.bytesRead += Math.min(RECALL_FILE_PROBE_BYTES, safeFileSize(path));
    const firstTime = first ? usableTimestamp(first) : null;
    return firstTime != null && firstTime > toTime ? "skip" : "read";
  }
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
