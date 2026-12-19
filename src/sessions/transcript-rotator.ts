import { appendFileSync, closeSync, openSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import {
  isRawJsonlLine, iterateJsonlBackwardsSync, parseJsonl, reportRawJsonlLines, serializeJsonlRecord, type RawJsonlLine,
} from "../jsonl.js";
import { log } from "../logger.js";
import {
  acquireRotationLock, isAfterMessage, monthNow, monthOf, readCompleteLinesFromFd, sameInode, spliceAppendsSince,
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
  // Month for which rotation already ran and found nothing to roll — skip
  // re-reading an all-current-month file until the month turns over.
  private rotateSkipMonth = new Map<string, string>();

  constructor(private readonly rotateBytes: number, private readonly deps: TranscriptRotatorDeps) {}

  /** The key's files moved underneath it: the skip no longer describes them. */
  forget(key: string): void {
    this.rotateSkipMonth.delete(key);
  }

  /**
   * Roll messages from prior months out of the active transcript into
   * _archive_<key>_<YYYY-MM>.jsonl siblings once the active file outgrows
   * rotateBytes. Keeps the active file — and everything priced by its size:
   * first-access load, search of recent history, /status counts — bounded
   * for a daemon that runs for months.
   *
   * Crash safety: archives are appended before the active file is rewritten
   * (atomically, via rename). If we die in between, the next rotation skips
   * already-archived messages via isAfterMessage instead of duplicating them.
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

    // SERIALIZE ROTATORS ACROSS PROCESSES. `get()` triggers rotation, and
    // `get()` is called from a second process — a CLI command such as
    // `tomo lcm search` builds its own SessionStore while the daemon is up. Two rotators interleaving is not a thought
    // experiment: both read the same file, both write a temp, and both rename
    // it over the original, so the later rename either loses the earlier
    // rotator's work or, with the old FIXED temp name, fails with ENOENT
    // because the other process already renamed that exact path away.
    //
    // acquireRotationLock never throws: a lock that cannot be taken (a
    // read-only sessions directory, EACCES, EMFILE) must skip the rotation,
    // not propagate out of `get()` — which every inbound message goes through.
    const lock = acquireRotationLock(file, key);
    if (!lock) {
      log.debug({ key }, "Transcript rotation not started this pass (lock held elsewhere or unavailable)");
      return;
    }
    // ROTATION MAY NOT THROW OUT OF HERE. The header above states the
    // contract — degrade to "don't rotate", never to "don't receive" — but
    // the body only honoured it for the failures it anticipated one at a
    // time. The unguarded ones are ordinary: `appendFileSync` onto an archive
    // and `writeFileSync` of the rewrite are bare calls (ENOSPC, EACCES,
    // EROFS, EMFILE), and `monthOf` used to raise RangeError on a record with
    // an unusable timestamp. Any of them escaped through `get()` and
    // `append()`, so every inbound message for that key was dropped until
    // someone hand-fixed the file. One catch around the whole pass, at the
    // boundary the contract is written on.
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
   * Two things beyond the plain read-modify-rename it replaces:
   *
   * - The file is read through a PINNED fd and the byte offset of the last
   *   complete line is remembered, so appends that land while we are working
   *   can be identified and spliced onto the replacement instead of being
   *   erased by the rename. The lock stops other rotators; it does not stop
   *   the daemon's `appendFileSync`, which is a different code path entirely
   *   and must not be blocked.
   * - Every read is tolerant of the file being replaced or removed underneath
   *   it (a file removed or replaced by hand, another rotator that took over
   *   a stale lock):
   *   rotation is an optimization, so it gives up quietly rather than throwing
   *   out of `get()`.
   */
  private rotateTranscriptLocked(key: string, file: string, currentMonth: string, lock: RotationLock): void {
    let fd: number;
    try {
      fd = openSync(file, "r");
    } catch {
      // Vanished between the stat and here. Nothing to rotate.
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

      // preserveUnparseable: rotation rewrites the active transcript, so a
      // line we could not parse has to come back out. It stays in the active
      // file rather than being archived — its timestamp is exactly the thing
      // we could not read, so there is no month to file it under.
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
    // Union element type: `keep` carries both real messages and the carriers
    // for lines nobody could parse.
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
        // No usable timestamp means no month to file it under — the same
        // position a line nobody could parse is in, and it is kept for the
        // same reason: rotation rewrites the active file, so anything not
        // archived has to come back out of it. Counted so the file can be
        // repaired rather than silently accumulating unarchivable records.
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
      appendFileSync(archivePath, fresh.map((m) => JSON.stringify(m)).join("\n") + "\n");
    }

    // UNIQUE TEMP NAME. The old fixed `.rotate-tmp` was a shared mutable path:
    // two rotators wrote the same file and both renamed it into place, which
    // is how one of them ends up renaming a path the other already moved.
    // pid + random matches writeFileAtomicSync (fs-utils.ts) and pruneTools.
    const tmp = `${file}.rotate-tmp.${process.pid}.${randomUUID().slice(0, 8)}`;
    // A FAILED WRITE STILL LEAVES A FILE. ENOSPC/EACCES/EIO can throw after
    // the path has been created, and with a unique name per pass nothing ever
    // overwrites the corpse — every failing rotation drops another
    // `.rotate-tmp.<pid>.<uuid>` beside the transcript. The caller's catch
    // (see `maybeRotate`) turns the throw into "don't rotate", so this
    // is the only place that still knows the name. Every other abandon path
    // below unlinks; so does this one, then rethrows unchanged.
    try {
      writeFileSync(tmp, keep.length > 0 ? keep.map(serializeJsonlRecord).join("\n") + "\n" : "");
    } catch (err) {
      try { unlinkSync(tmp); } catch { /* best-effort */ }
      throw err;
    }

    // SPLICE LATE APPENDS. Everything appended between our read and this line
    // is not in `tmp` — on the old code the rename below erased it,
    // permanently and with no log line, and `getLastSeq` then re-derived seq
    // from the surviving tail so the next message reused a seq that was
    // already taken. Copy those bytes onto the replacement first.
    const spliced = spliceAppendsSince(fd, bytesRead, tmp, key);
    if (!spliced.ok) {
      // We could not carry the concurrent appends across, so installing the
      // rewrite would destroy them. Abandon this pass instead: the original
      // file still holds every message, and the already-written archive
      // entries are skipped next time by the isAfterMessage check. Until
      // that next pass succeeds, those records exist in BOTH files, and
      // searchTranscript reports them twice: a visible duplicate, chosen over
      // the alternative of archiving after the rename, which would leave a
      // crash between the two with the records in neither.
      log.warn({ key }, "Abandoning transcript rotation: concurrent appends could not be carried over");
      try { unlinkSync(tmp); } catch { /* best-effort */ }
      return;
    }

    // MAY WE STILL INSTALL? The rename below is the one destructive step, and
    // two things can have changed since the lock was taken:
    //
    // - THE LOCK. A rotator that ran past ROTATE_LOCK_STALE_MS, or whose
    //   lock was displaced by a takeover made in error, no longer holds it,
    //   and whoever does is about to rename its own rewrite over this file.
    //   Two installs of two snapshots is the double-rotation the lock exists
    //   to prevent; the one that lost the lock steps aside.
    // - THE FILE. Someone removes the transcript by hand and the daemon
    //   recreates it; the pinned fd still reads the OLD inode, so nothing we
    //   spliced came from the new file, and renaming over it would erase
    //   everything written there. The open descriptor is what makes dev+ino
    //   trustworthy here: an inode with a descriptor on it cannot be freed,
    //   so it cannot be reused for the replacement.
    //
    // Both checks sit immediately before the rename: the gap between them
    // and it is a few syscalls, against a staleness window of minutes.
    if (!lock.stillHeld()) {
      log.warn({ key }, "Abandoning transcript rotation: the rotation lock is no longer ours");
      try { unlinkSync(tmp); } catch { /* best-effort */ }
      return;
    }
    if (!sameInode(fd, file)) {
      log.warn({ key, file }, "Abandoning transcript rotation: the transcript was replaced underneath it");
      try { unlinkSync(tmp); } catch { /* best-effort */ }
      return;
    }

    try {
      renameSync(tmp, file);
    } catch (err) {
      log.warn({ err, key }, "Transcript rotation could not install the rewritten file; leaving the original in place");
      try { unlinkSync(tmp); } catch { /* best-effort */ }
      return;
    }

    // NARROWED, NOT CLOSED. A writer that opened the path just before the
    // rename holds the old inode and its append lands there, where no path
    // points any more. Draining it here recovers those bytes, but the window
    // is only bounded by how long that writer holds its descriptor: an append
    // that arrives after this read is unrecoverable, because the inode is
    // unlinked once we close our own fd. In practice appendFileSync opens,
    // writes and closes in one call, so the exposure is microseconds — but it
    // is a narrowing, not an elimination, and a lock the APPENDER also took
    // would be the only way to close it.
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
