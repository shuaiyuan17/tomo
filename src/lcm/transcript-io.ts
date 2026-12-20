/**
 * File IO shared by everything that rewrites a live SDK session JSONL file
 * (compact, prune-tools, stale-usage, relink): pinned reads through the last complete
 * line, the post-rename drain of the old inode, and the staging-file sweep.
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
 * One line of an SDK JSONL file as a rewriter sees it: a parsed event, or the
 * carrier of a line that could not be parsed, kept verbatim. Narrow with
 * `isRawJsonlLine` before touching any field.
 */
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
 * Reads the file through `fd` up to its last complete line.
 *
 * - `text`: the bytes through the last `\n`.
 * - `size`: the offset just past that `\n`, the cursor for a later splice. Not
 *   EOF: a cursor past a partial line would never re-read it once the SDK
 *   finishes the write.
 * - `hasPartialTail`: the file ends without a newline (an SDK write in
 *   flight). The caller must not rename until it resolves.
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
 * Reads the complete lines appended after `offset`.
 *
 * - `readUpTo`: the end of the last complete line read. Advance the cursor to
 *   exactly this, never to a fresh stat, which would skip bytes appended
 *   between this fstat and that stat. A partial line stays past it for the
 *   next pass.
 * - `hasPartialTail`: bytes past `readUpTo` (an SDK write in flight). A
 *   destructive rewrite must not proceed, or it clobbers them.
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
 * Appends the complete lines that land on the old inode (through `sourceFd`)
 * after the rename to the new file, re-pointing parents in `removedUuids` at
 * `summaryUuid`. A rewrite that removed no events passes an empty set and any
 * `summaryUuid`.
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

/**
 * The lines appended past `cursor` since a snapshot, kept as they are (the
 * rewrites that change no chain: prune, the usage cap), a uuid only once.
 * Retries while a line is half-written; `partial`: one still was, and the
 * rewrite must not rename over it.
 */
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

/**
 * The rewriters are synchronous, yet their retry loops must let wall time pass
 * so the SDK's appends in another process get scheduled.
 */
export function sleepMs(ms: number): void {
  sleepSync(ms);
}

/** A staging corpse is stale once it is older than this. */
const STAGING_CORPSE_MAX_AGE_MS = 60 * 60 * 1000;

/**
 * Every session-rewrite staging file: `<sessionId>.jsonl.` plus a suffix ending
 * in `.tmp`. That covers `writeFileAtomicSync`'s `.<pid>.<uuid>.tmp` and the
 * `.pruning.tmp` and `.compacting.tmp` names (fixed or with pid + uuid) older
 * versions left behind. Anchored on `.jsonl.` so it never matches a session
 * file.
 */
const STAGING_TMP_RE = /\.jsonl\..+\.tmp$/;

/**
 * Deletes session-rewrite staging files older than `maxAgeMs` from `dir`, and
 * returns how many. Never throws: a compact must not fail because this
 * housekeeping did.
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
