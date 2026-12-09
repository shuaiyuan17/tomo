/**
 * File IO shared by everything that rewrites a live SDK session JSONL file
 * (compact, prune-tools, stale-usage): pinned reads through the last complete
 * line, the post-rename drain of the old inode, and the staging-file sweep.
 * Also re-exported from compact.ts, where these used to be defined.
 */
import {
  appendFileSync, unlinkSync, openSync, fstatSync, readSync, closeSync, readdirSync, statSync,
} from "node:fs";
import { join } from "node:path";
import { log } from "../logger.js";
import type { TranscriptEvent } from "../sessions/transcript-event.js";
import { isRawJsonlLine, parseJsonl, serializeJsonlRecord, type RawJsonlLine } from "../jsonl.js";
import { sleepSync } from "../sleep.js";

/**
 * One line of an SDK JSONL file as a rewriting caller sees it: either a parsed
 * event, or an opaque carrier for a line that could not be parsed and is being
 * preserved verbatim. Narrow with `isRawJsonlLine` before touching any field.
 */
export type SdkEntry = SdkEvent | RawJsonlLine;

export interface SdkEvent extends TranscriptEvent {
  type: string;
  message?: {
    role: string;
    content: any;
  };
  [key: string]: any;
}

/**
 * Read the file atomically up through the last complete line.
 *
 * Returns `{text, size, hasPartialTail}`:
 *   - `text`: bytes up to and including the last `\n` (no partial).
 *   - `size`: byte offset of the last-newline+1. The caller uses this as
 *     the cursor for any later append-splice. Pinning to the last-newline
 *     boundary (NOT current EOF) is critical: if the file ends mid-write,
 *     setting the cursor at EOF would cause the late-splice loop to never
 *     re-read those partial bytes once the SDK flushes the rest.
 *   - `hasPartialTail`: true when the file ends without a newline (an SDK
 *     write was in flight at read time). The caller must treat this as a
 *     pending write and refuse to rename until it resolves.
 *
 * Exported for testing only.
 */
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

/**
 * Read events appended to a JSONL file after a given byte offset.
 *
 * Returns:
 *   - `events`: parsed events in the bytes read
 *   - `readUpTo`: the byte offset of the END of the last complete line we
 *     consumed. The caller must advance any cursor strictly to this — never
 *     to a fresh statSync, which would skip bytes appended after our internal
 *     fstat but before the outer stat. Partial trailing bytes (SDK mid-write)
 *     stay below `readUpTo` so a subsequent pass can re-read them once the
 *     write completes.
 *   - `hasPartialTail`: true when bytes exist past `readUpTo` (i.e. an SDK
 *     write is mid-flight). The caller must NOT proceed to a destructive
 *     rewrite while this is true — the partial bytes would be clobbered.
 *
 * Exported for testing only.
 */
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

/** Shared with prune-tools, which rewrites the same live JSONL files. */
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

/** Shared with prune-tools, which rewrites the same live JSONL files. */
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
  // Locate the last newline. Bytes up to and including that newline form
  // complete lines; anything after is a partial mid-write tail we leave
  // alone so the next pass can re-read it.
  const lastNl = buf.subarray(0, total).lastIndexOf(0x0A);
  if (lastNl < 0) {
    // Entire tail is one partial line — caller's cursor must NOT advance.
    return { events: [], readUpTo: offset, hasPartialTail: total > 0 };
  }
  const completeBytes = buf.subarray(0, lastNl + 1).toString("utf-8");
  // preserveUnparseable: both callers splice these events straight back into
  // the file they are rewriting.
  const events: SdkEntry[] = parseJsonl<SdkEvent>(completeBytes, { preserveUnparseable: true });
  return {
    events,
    readUpTo: offset + lastNl + 1,
    hasPartialTail: total > lastNl + 1,
  };
}

/**
 * Shared with prune-tools. Pass empty `removedUuids` (and any value for
 * `summaryUuid`) when the rewrite removed no events — the re-stitch is then
 * a no-op and this purely drains late appends from the old inode.
 */
export function drainOldInodeAfterRename(args: {
  sourceFd: number;
  startOffset: number;
  path: string;
  removedUuids: Set<string>;
  summaryUuid: string;
  seenLateUuids: Set<string>;
}): { appended: number; partialStillPending: boolean } {
  let cursor = args.startOffset;
  let appended = 0;
  let partialStillPending = false;
  let quietPasses = 0;

  for (let pass = 0; pass < 10; pass++) {
    const { events, readUpTo, hasPartialTail } = readSinceOffsetFromFd(args.sourceFd, cursor);
    const lines: string[] = [];
    for (const e of events) {
      if (isRawJsonlLine(e)) {
        lines.push(serializeJsonlRecord(e));
        appended++;
        continue;
      }
      if (e.uuid && args.seenLateUuids.has(e.uuid)) continue;
      const event = { ...e };
      if (event.parentUuid && args.removedUuids.has(event.parentUuid)) {
        event.parentUuid = args.summaryUuid;
      }
      lines.push(JSON.stringify(event));
      appended++;
      if (e.uuid) args.seenLateUuids.add(e.uuid);
    }

    if (lines.length > 0) {
      appendFileSync(args.path, lines.join("\n") + "\n");
    }

    cursor = readUpTo;
    partialStillPending = hasPartialTail;
    quietPasses = events.length === 0 && !hasPartialTail ? quietPasses + 1 : 0;
    // Two empty reads give an SDK fd that survived rename a short chance to
    // flush one final append before we release our old-inode fd.
    if (quietPasses >= 2) break;
    if (pass < 9) sleepMs(5);
  }

  return { appended, partialStillPending };
}

/** True while `path` still names the inode `fd` was opened on (same dev + ino). */
export function pathStillOnInode(path: string, fd: number): boolean {
  try {
    const opened = fstatSync(fd);
    const current = statSync(path);
    return opened.dev === current.dev && opened.ino === current.ino;
  } catch {
    return false;
  }
}

/**
 * Synchronous millisecond sleep. Uses Atomics.wait on a SharedArrayBuffer
 * because compactSession's API contract is sync — we need the loop to yield
 * wall time so the SDK's separate-process appends get scheduled, without
 * restructuring the caller as async.
 */
export function sleepMs(ms: number): void {
  sleepSync(ms);
}

/** A staging corpse is stale once it is older than this. */
const STAGING_CORPSE_MAX_AGE_MS = 60 * 60 * 1000;

/**
 * Names every session-rewrite staging file this codebase produces:
 * `<sessionId>.jsonl` plus a per-call suffix and `.tmp` — the
 * `.<pid>.<uuid>.tmp` of `writeFileAtomicSync`, the `.pruning.tmp` prune-tools used to write,
 * and the `.compacting.tmp` compact used to write (both the historical fixed
 * name and the pid+uuid one). Anchored on `.jsonl.` so it can never match a
 * session file itself.
 */
const STAGING_TMP_RE = /\.jsonl\..+\.tmp$/;

/**
 * Delete session-rewrite staging files older than `maxAgeMs` from `dir`.
 *
 * Best-effort and never throws: this is housekeeping in front of the real
 * work, and a compact must not fail because a directory listing did.
 * Returns the number of files removed (for logging and tests).
 */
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
