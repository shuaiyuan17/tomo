import { closeSync, openSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { dirname } from "node:path";
import { appendLinesSync, fsyncDirQuietly, fsyncFileSync, pathStillOnInode } from "../fs-utils.js";
import {
  isRawJsonlLine, iterateJsonlBackwardsSync, parseJsonl, reportRawJsonlLines, serializeJsonlRecord, type RawJsonlLine,
} from "../jsonl.js";
import { log } from "../logger.js";
import {
  acquireRotationLock, isAfterMessage, monthNow, monthOf, readCompleteLinesFromFd, spliceAppendsSince,
  type RotationLock,
} from "./transcript-rotation.js";
import type { SessionMessage } from "./types.js";

export interface TranscriptRotatorDeps {
  /** The key's active transcript (the store's `transcriptPath`: the legacy migration runs first). */
  transcriptPath(key: string): string;
  /** The key's rotation archive for one month. */
  transcriptArchivePath(key: string, month: string): string;
}

/**
 * Moves prior months of an active transcript that outgrew its size to
 * `_archive_<stem>_<YYYY-MM>.jsonl` (lock and splice: transcript-rotation.ts).
 * Never throws: a rotation that cannot run is skipped, never a message lost.
 */
export class TranscriptRotator {
  // Per key, the month in which a pass found nothing to roll: skip re-reading
  // an all-current-month file until the month turns.
  private rotateSkipMonth = new Map<string, string>();

  constructor(private readonly rotateBytes: number, private readonly deps: TranscriptRotatorDeps) {}

  /** The key's files moved underneath it: the skip no longer describes them. */
  forget(key: string): void {
    this.rotateSkipMonth.delete(key);
  }

  /**
   * Archives are appended and fsynced before the fsynced replacement is renamed
   * in; after a crash between them the next pass skips what was archived
   * (isAfterMessage).
   */
  maybeRotate(key: string): void {
    const file = this.deps.transcriptPath(key);
    let size: number;
    try {
      size = statSync(file).size;
    } catch {
      return;
    }
    if (size < this.rotateBytes) return;

    const currentMonth = monthNow();
    if (this.rotateSkipMonth.get(key) === currentMonth) return;

    // Serialized across processes: two rotators renaming over one file lose one's work.
    const lock = acquireRotationLock(file, key);
    if (!lock) {
      log.debug({ key }, "Transcript rotation not started this pass (lock held elsewhere or unavailable)");
      return;
    }
    // Nothing may escape: through `get()` or `append()` it would drop every inbound message for the key.
    try {
      this.rotateTranscriptLocked(key, file, currentMonth, lock);
    } catch (err) {
      log.warn({ err, key }, "Transcript rotation failed; leaving the active transcript in place");
    } finally {
      lock.release();
    }
  }

  /**
   * Read through a pinned fd, so appends landing meanwhile are spliced onto the
   * replacement (the lock stops rotators, not the daemon's appends). A file
   * removed or replaced underneath makes it give up quietly.
   */
  private rotateTranscriptLocked(key: string, file: string, currentMonth: string, lock: RotationLock): void {
    let fd: number;
    try {
      fd = openSync(file, "r");
    } catch {
      // Gone since the stat: nothing to rotate.
      return;
    }

    try {
      let text: string;
      let bytesRead: number;
      let partial: boolean;
      try {
        ({ text, bytesRead, partial } = readCompleteLinesFromFd(fd, 0));
      } catch (err) {
        log.warn({ err, key }, "Could not read transcript for rotation; skipping this pass");
        return;
      }
      if (partial) {
        // The rename would drop an unfinished last line. The store's next
        // append ends it (`appendLinesSync`), and a later pass rotates.
        log.info({ key }, "The transcript ends in an unfinished line; skipping rotation this pass");
        return;
      }

    // Unparseable lines stay in the active file: no timestamp, no month.
      const all = parseJsonl<SessionMessage>(text, { preserveUnparseable: true });
      reportRawJsonlLines(all, { key, file, op: "transcript-rotate" });
      this.rotateFromSnapshot(key, file, currentMonth, fd, all, bytesRead, lock);
    } finally {
      closeSync(fd);
    }
  }

  private rotateFromSnapshot(
    key: string,
    file: string,
    currentMonth: string,
    fd: number,
    all: (SessionMessage | RawJsonlLine)[],
    bytesRead: number,
    lock: RotationLock,
  ): void {
    const keep: (SessionMessage | RawJsonlLine)[] = [];
    const byMonth = new Map<string, SessionMessage[]>();
    let undated = 0;
    for (const msg of all) {
      if (isRawJsonlLine(msg)) {
        keep.push(msg);
        continue;
      }
      const month = monthOf(msg.timestamp);
      if (month === null) {
        // No month: kept, and counted so the file can be repaired.
        undated++;
        keep.push(msg);
        continue;
      }
      if (month >= currentMonth) {
        keep.push(msg);
        continue;
      }
      let bucket = byMonth.get(month);
      if (!bucket) byMonth.set(month, bucket = []);
      bucket.push(msg);
    }
    if (undated > 0) {
      log.warn(
        { key, file, undated },
        "Transcript records without a usable timestamp were kept in the active file; they cannot be archived",
      );
    }
    if (byMonth.size === 0) {
      // Everything is current-month; nothing can roll until the month turns.
      this.rotateSkipMonth.set(key, currentMonth);
      return;
    }

    for (const [month, msgs] of byMonth) {
      const archivePath = this.deps.transcriptArchivePath(key, month);
      let lastArchived: SessionMessage | undefined;
      for (const record of iterateJsonlBackwardsSync<SessionMessage>(archivePath)) {
        lastArchived = record;
        break;
      }
      const fresh = lastArchived ? msgs.filter((m) => isAfterMessage(m, lastArchived)) : msgs;
      if (fresh.length === 0) continue;
      appendLinesSync(archivePath, fresh.map((m) => JSON.stringify(m)).join("\n") + "\n", { durable: true });
    }

    // A unique temp name per pass, so two rotators never share one (pid +
    // random, like writeFileAtomicSync in fs-utils.ts).
    const tmp = `${file}.rotate-tmp.${process.pid}.${randomUUID().slice(0, 8)}`;
    // Only this frame knows the unique tmp name, so it unlinks on failure.
    try {
      writeFileSync(tmp, keep.length > 0 ? keep.map(serializeJsonlRecord).join("\n") + "\n" : "");
    } catch (err) {
      try { unlinkSync(tmp); } catch { /* best-effort */ }
      throw err;
    }

    // Appends since our read: the rename would erase them and reuse their seqs.
    const spliced = spliceAppendsSince(fd, bytesRead, tmp, key);
    if (!spliced.ok || spliced.partial) {
      // Abandon: the original holds everything, and archived entries are skipped
      // next time. Shown twice until then, which beats a crash leaving them in
      // neither file.
      // `unfinished`: the rename would drop a half-written line.
      log.warn({ key, unfinished: spliced.partial }, "Abandoning transcript rotation: concurrent appends could not be carried over");
      try { unlinkSync(tmp); } catch { /* best-effort */ }
      return;
    }

    // Before the one destructive step: the lock must still be ours, and the
    // path must be the pinned inode (the open fd keeps it from being reused,
    // so dev+ino is reliable).
    if (!lock.stillHeld()) {
      log.warn({ key }, "Abandoning transcript rotation: the rotation lock is no longer ours");
      try { unlinkSync(tmp); } catch { /* best-effort */ }
      return;
    }
    if (!pathStillOnInode(file, fd)) {
      log.warn({ key, file }, "Abandoning transcript rotation: the transcript was replaced underneath it");
      try { unlinkSync(tmp); } catch { /* best-effort */ }
      return;
    }

    try {
      fsyncFileSync(tmp);
      renameSync(tmp, file);
    } catch (err) {
      log.warn({ err, key }, "Transcript rotation could not install the rewritten file; leaving the original in place");
      try { unlinkSync(tmp); } catch { /* best-effort */ }
      return;
    }
    fsyncDirQuietly(dirname(file));

    // A writer that opened the path just before the rename appended to the old
    // inode: drain it. An append after this read is lost, a microsecond window
    // only a shared lock would close.
    const drained = spliceAppendsSince(fd, spliced.cursor, file, key);
    if (!drained.ok) {
      log.error(
        { key, file },
        "Messages appended during rotation could not be recovered from the replaced file; they are lost",
      );
    }
    log.info(
      { key, months: [...byMonth.keys()].sort(), archived: all.length - keep.length, kept: keep.length },
      "Transcript rotated: prior months moved to archive files",
    );
  }
}
