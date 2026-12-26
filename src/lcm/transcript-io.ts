/** IO for rewriting a live SDK session file: pinned reads to the last complete line, the old-inode drain, staging sweeps. */
import {
  appendFileSync, unlinkSync, openSync, fstatSync, readSync, closeSync, readdirSync, statSync,
} from "node:fs";
import { join } from "node:path";
import { log } from "../logger.js";
import type { TranscriptEvent } from "../sessions/transcript-event.js";
import { isRawJsonlLine, parseJsonl, serializeJsonlRecord, type RawJsonlLine } from "../jsonl.js";
import { sleepSync } from "../sleep.js";

/** Narrow with `isRawJsonlLine` first. */
export type SdkEntry = SdkEvent | RawJsonlLine;

export interface SdkEvent extends TranscriptEvent {
  type: string;
  message?: {
    role: string;
    content: unknown;
  };
  [key: string]: unknown;
}

/** `readWholeFileFromFd` on a path. Exported for tests only. */
export function readWholeFile(path: string): {
  text: string;
  size: number;
  hasPartialTail: boolean;
} {
  const fd = openSync(path, "r");
  try {
    return readWholeFileFromFd(fd);
  } finally {
    closeSync(fd);
  }
}

/** `readSinceOffsetFromFd` on a path. Exported for tests only. */
export function readSinceOffset(
  path: string,
  offset: number,
): { events: SdkEntry[]; readUpTo: number; hasPartialTail: boolean } {
  const fd = openSync(path, "r");
  try {
    return readSinceOffsetFromFd(fd, offset);
  } finally {
    closeSync(fd);
  }
}

/**
 * `size` is just past the last `\n`, not EOF: a cursor past a partial line
 * would never reread it. `hasPartialTail`: an SDK write in flight; do not
 * rename until it resolves.
 */
export function readWholeFileFromFd(fd: number): {
  text: string;
  size: number;
  hasPartialTail: boolean;
} {
  const totalSize = fstatSync(fd).size;
  const buf = Buffer.alloc(totalSize);
  let total = 0;
  while (total < totalSize) {
    const n = readSync(fd, buf, total, totalSize - total, total);
    if (n === 0) break; // EOF earlier than fstat reported (shouldn't happen)
    total += n;
  }
  const lastNl = buf.subarray(0, total).lastIndexOf(0x0A);
  if (lastNl < 0) {
    // Empty file, or file is one in-flight partial line.
    return { text: "", size: 0, hasPartialTail: total > 0 };
  }
  return {
    text: buf.subarray(0, lastNl + 1).toString("utf-8"),
    size: lastNl + 1,
    hasPartialTail: total > lastNl + 1,
  };
}

/**
 * Advance the cursor to exactly `readUpTo`, never a fresh stat (that would
 * skip bytes). `hasPartialTail`: a write in flight, which a destructive
 * rewrite must not clobber.
 */
export function readSinceOffsetFromFd(
  fd: number,
  offset: number,
): { events: SdkEntry[]; readUpTo: number; hasPartialTail: boolean } {
  const size = fstatSync(fd).size;
  if (size <= offset) return { events: [], readUpTo: offset, hasPartialTail: false };
  const buf = Buffer.alloc(size - offset);
  let total = 0;
  while (total < buf.length) {
    const n = readSync(fd, buf, total, buf.length - total, offset + total);
    if (n === 0) break;
    total += n;
  }
  const lastNl = buf.subarray(0, total).lastIndexOf(0x0A);
  if (lastNl < 0) {
    // The whole tail is one partial line: the cursor must not advance.
    return { events: [], readUpTo: offset, hasPartialTail: total > 0 };
  }
  const completeBytes = buf.subarray(0, lastNl + 1).toString("utf-8");
  // Every caller splices these straight back into the file it is rewriting.
  const events: SdkEntry[] = parseJsonl<SdkEvent>(completeBytes, { preserveUnparseable: true });
  return {
    events,
    readUpTo: offset + lastNl + 1,
    hasPartialTail: total > lastNl + 1,
  };
}

/**
 * Lines landing on the old inode after the rename, parents in `removedUuids`
 * re-pointed at `summaryUuid`. Never throws: the rewrite is published, so a
 * failed read or append ends the drain with an error logged and
 * `drainIncomplete` (what it had not carried yet is lost, as after its last
 * pass), and the caller goes on to report the publish, with that flag, and
 * write its trigger.
 */
export function drainOldInodeAfterRename(args: {
  sourceFd: number;
  startOffset: number;
  path: string;
  removedUuids: Set<string>;
  summaryUuid: string;
  seenLateUuids: Set<string>;
}): { appended: number; partialStillPending: boolean; drainIncomplete: boolean } {
  const progress = { appended: 0, partialStillPending: false, drainIncomplete: false };
  try {
    drainPasses(args, progress);
  } catch (err) {
    progress.drainIncomplete = true;
    log.error({ err, path: args.path }, "The drain after a published rewrite failed; a write that reached the replaced file after the rename may be lost");
  }
  return progress;
}

function drainPasses(
  args: Parameters<typeof drainOldInodeAfterRename>[0],
  progress: { appended: number; partialStillPending: boolean },
): void {
  let cursor = args.startOffset;
  let quietPasses = 0;

  for (let pass = 0; pass < 10; pass++) {
    const { events, readUpTo, hasPartialTail } = readSinceOffsetFromFd(args.sourceFd, cursor);
    const lines: string[] = [];
    for (const e of events) {
      if (isRawJsonlLine(e)) {
        lines.push(serializeJsonlRecord(e));
        continue;
      }
      if (e.uuid && args.seenLateUuids.has(e.uuid)) continue;
      const event = { ...e };
      if (event.parentUuid && args.removedUuids.has(event.parentUuid)) {
        event.parentUuid = args.summaryUuid;
      }
      lines.push(JSON.stringify(event));
      if (e.uuid) args.seenLateUuids.add(e.uuid);
    }

    if (lines.length > 0) {
      appendFileSync(args.path, lines.join("\n") + "\n");
      progress.appended += lines.length;
    }

    cursor = readUpTo;
    progress.partialStillPending = hasPartialTail;
    quietPasses = events.length === 0 && !hasPartialTail ? quietPasses + 1 : 0;
    // Two empty reads give an SDK fd that survived rename a short chance to
    // flush one final append before we release our old-inode fd.
    if (quietPasses >= 2) break;
    if (pass < 9) sleepMs(5);
  }
}

/** What a rewrite's caller tells whoever ran it when `drainIncomplete` is set. */
export const DRAIN_INCOMPLETE_NOTE = "The rewrite was published, but carrying over a write that reached the replaced file failed: that write may be missing (see the log)";

/** The fields a rewrite's JSON report adds for `drainIncomplete`. */
export function drainIncompleteReport(result: { drainIncomplete?: true }): { drainIncomplete?: true; warning?: string } {
  return result.drainIncomplete ? { drainIncomplete: true, warning: DRAIN_INCOMPLETE_NOTE } : {};
}

/** For rewrites that change no chain; `partial`: a line was still half-written, so do not rename. */
export function readLateAppends(fd: number, cursor: number): { late: SdkEntry[]; seenLateUuids: Set<string>; cursor: number; partial: boolean } {
  const late: SdkEntry[] = [];
  const seenLateUuids = new Set<string>();
  let partial = false;
  for (let pass = 0; pass < 8; pass++) {
    const r = readSinceOffsetFromFd(fd, cursor);
    for (const e of r.events) {
      if (!isRawJsonlLine(e) && e.uuid) {
        if (seenLateUuids.has(e.uuid)) continue;
        seenLateUuids.add(e.uuid);
      }
      late.push(e);
    }
    cursor = r.readUpTo;
    partial = r.hasPartialTail;
    if (!partial) break;
    if (pass < 7) sleepMs(5);
  }
  return { late, seenLateUuids, cursor, partial };
}

/** Synchronous rewriters must let wall time pass for the SDK's appends. */
export function sleepMs(ms: number): void {
  sleepSync(ms);
}

/** A staging corpse is stale once it is older than this. */
const STAGING_CORPSE_MAX_AGE_MS = 60 * 60 * 1000;

/** `<sessionId>.jsonl.` plus anything ending `.tmp`: today's and older staging names, never a session file. */
const STAGING_TMP_RE = /\.jsonl\..+\.tmp$/;

/** Never throws: housekeeping must not fail a compact. */
export function sweepStaleStagingFiles(
  dir: string,
  now: number = Date.now(),
  maxAgeMs: number = STAGING_CORPSE_MAX_AGE_MS,
): number {
  let removed = 0;
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return 0; // no directory yet, or unreadable — nothing to sweep
  }
  for (const name of entries) {
    if (!STAGING_TMP_RE.test(name)) continue;
    const full = join(dir, name);
    try {
      // mtime, not ctime: a corpse is never touched again after it is written,
      // so its last write IS its age.
      if (now - statSync(full).mtimeMs < maxAgeMs) continue;
      unlinkSync(full);
      removed++;
    } catch { /* raced with another sweep, or not ours to delete */ }
  }
  if (removed > 0) log.info({ dir, removed }, "Swept stale session staging files");
  return removed;
}
