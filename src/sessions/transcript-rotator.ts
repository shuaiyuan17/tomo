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
 * Rotation of an active transcript that outgrew its size: prior months move
 * to `_archive_<stem>_<YYYY-MM>.jsonl` siblings (the lock, the pinned read
 * and the splice of late appends are in transcript-rotation.ts). Owns the
 * size threshold and, per key, the month a pass found nothing to roll.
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
   * Once the active transcript outgrows rotateBytes, move prior months' messages
   * into `_archive_<stem>_<YYYY-MM>.jsonl` siblings. Keeps the active file, and
   * everything priced by its size (first load, recent search, /status counts),
   * bounded for a daemon that runs for months.
   *
   * Archives are appended and fsynced before the active file is atomically
   * replaced, and the replacement is fsynced before the rename: a power loss
   * must not leave the rename on disk without the bytes it moved. After a
   * crash in between, the next rotation skips already-archived messages via
   * isAfterMessage instead of duplicating them.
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

    // Rotators are serialized across processes: a CLI command (e.g. `tomo lcm
    // search`) builds its own SessionStore while the daemon runs, and two
    // rotators renaming over the same file lose one's work. A lock that cannot
    // be taken skips the rotation.
    const lock = acquireRotationLock(file, key);
    if (!lock) {
      log.debug({ key }, "Transcript rotation not started this pass (lock held elsewhere or unavailable)");
      return;
    }
    // Nothing may throw out of here: an escape through `get()` or `append()`
    // would drop every inbound message for the key. One catch around the whole
    // pass covers the bare archive append and rewrite (ENOSPC, EACCES, EROFS,
    // EMFILE) as well as anything unforeseen.
    try {
      this.rotateTranscriptLocked(key, file, currentMonth, lock);
    } catch (err) {
      log.warn({ err, key }, "Transcript rotation failed; leaving the active transcript in place");
    } finally {
      lock.release();
    }
  }

  /**
   * The rotation itself, with the lock held.
   *
   * - The file is read through a pinned fd, and the offset of the last complete
   *   line is kept, so appends that land meanwhile are spliced onto the
   *   replacement instead of erased by the rename. The lock stops other
   *   rotators, not the daemon's `appendFileSync`, which must not block.
   * - Every read tolerates the file being removed or replaced underneath it (by
   *   hand, or by a rotator that took over a stale lock): rotation gives up
   *   quietly.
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
      try {
        ({ text, bytesRead } = readCompleteLinesFromFd(fd, 0));
      } catch (err) {
        log.warn({ err, key }, "Could not read transcript for rotation; skipping this pass");
        return;
      }

      // Rotation rewrites the active transcript, so a line that cannot be parsed
      // must come back out. It stays in the active file: with no readable
      // timestamp there is no month to archive it under.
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
        // No usable timestamp, no month: kept in the active file like an
        // unparseable line. Counted so the file can be repaired rather than
        // silently gather records that can never be archived.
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
    // A failed write can still leave the file behind, and with a unique name
    // nothing would ever overwrite it. Only this frame knows the name, so it
    // unlinks, then rethrows to `maybeRotate`'s catch.
    try {
      writeFileSync(tmp, keep.length > 0 ? keep.map(serializeJsonlRecord).join("\n") + "\n" : "");
    } catch (err) {
      try { unlinkSync(tmp); } catch { /* best-effort */ }
      throw err;
    }

    // Anything appended since our read is not in `tmp`, and the rename would
    // erase it (and `getLastSeq` would then hand out a seq already used). Copy
    // those bytes onto the replacement first.
    const spliced = spliceAppendsSince(fd, bytesRead, tmp, key);
    if (!spliced.ok) {
      // Installing the rewrite would destroy the appends we could not carry.
      // Abandon: the original still holds every message, and the archive
      // entries already written are skipped next time (isAfterMessage). Until
      // then those records are in both files and search shows them twice; that
      // is chosen over archiving after the rename, where a crash between the
      // two would leave them in neither.
      log.warn({ key }, "Abandoning transcript rotation: concurrent appends could not be carried over");
      try { unlinkSync(tmp); } catch { /* best-effort */ }
      return;
    }

    // The rename is the one destructive step. Right before it, check:
    // - the lock: a rotator that ran past ROTATE_LOCK_STALE_MS, or was displaced
    //   by a mistaken takeover, steps aside for whoever holds it now;
    // - the file: if the transcript was removed and recreated, the pinned fd
    //   reads the old inode, and renaming over the new file would erase it. The
    //   open fd keeps the old inode from being freed and reused, so dev+ino is
    //   a reliable comparison.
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

    // A writer that opened the path just before the rename appends to the old
    // inode. Draining it here recovers those bytes, but an append that lands
    // after this read is lost once our fd closes. appendFileSync opens, writes
    // and closes in one call, so the window is microseconds; only a lock the
    // appender also took would close it.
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
