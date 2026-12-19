import { existsSync, linkSync, readdirSync } from "node:fs";
import { basename, join } from "node:path";
import { log } from "../logger.js";
import { renameIfPresent, sameFileOnDisk, unlinkIfPresent, type TranscriptReadFile } from "./store-support.js";
import {
  AMBIGUOUS_REMAINDER_RE, ARCHIVE_MONTH_RE, LEGACY_SIDECAR_REMAINDER_RE, familyMonths, fileTimestamp,
} from "./transcript-names.js";

/**
 * The transcript files of one sessions directory, by FILENAME STEM: which
 * files belong to a stem's family (the active file, rotation archives,
 * read-only legacy sidecars, parked quarantines), what a read covers and what
 * a writer may touch, and the one move a re-key or the legacy migration is
 * built from, which never overwrites its destination.
 *
 * Nothing here knows a session key: the store maps a key to its stem (and
 * runs the legacy migration first), then asks here. Owns only which move
 * primitive this filesystem takes (`carryMode`).
 */
export class TranscriptFiles {
  /**
   * The move primitive the migration uses, once the FILESYSTEM has answered
   * whether it can hard-link a transcript (see `moveWithoutClobber`). Null until
   * then; `carryModeLogged` is only about saying it once.
   */
  private carryMode: "link" | "rename" | null = null;
  private carryModeLogged: "link" | "rename" | null = null;

  constructor(private readonly dir: string) {}

  /** Monthly rotation archive paths for a filename stem, newest month first.
   *  Stem-based (not key-based) so the migration can list the legacy set.
   *
   *  THE WRITER'S LIST, and deliberately narrower than `transcriptReadSet`.
   *  The strict remainder test keeps three different things out of it: `dm:a`
   *  must not claim `dm:ab`'s archives (a prefix match alone would let it), and
   *  neither a `.legacy-<ts>.jsonl` sidecar nor an `.ambiguous-<ts>.jsonl`
   *  quarantine may ever appear here — rotation appends to what this returns
   *  and `migrateSessionKeyLocked` renames it, and both of those files are
   *  read-only by construction. */
  archivesForStem(stem: string, names: readonly string[] = this.dirNames()): string[] {
    const prefix = `_archive_${stem}_`;
    return names
      .filter((n) => n.startsWith(prefix) && /^\d{4}-\d{2}\.jsonl$/.test(n.slice(prefix.length)))
      .sort()
      .reverse()
      .map((n) => join(this.dir, n));
  }

  /**
   * Read-only legacy sidecars for one transcript filename base — `<stem>` for
   * the active file, `_archive_<stem>_<YYYY-MM>` for a rotation archive —
   * OLDEST FIRST, by the timestamp in the name.
   *
   * Matched by prefix plus an anchored remainder rather than a built regex,
   * because a migrated stem contains a `.` of its own (`<legacy>.<hash>`) and
   * interpolating that into a pattern would make it a wildcard.
   */
  legacySidecarsFor(base: string, names: readonly string[] = this.dirNames()): string[] {
    const prefix = `${base}.legacy-`;
    return names
      .filter((n) => n.startsWith(prefix) && LEGACY_SIDECAR_REMAINDER_RE.test(n.slice(base.length)))
      .sort()
      .map((n) => join(this.dir, n));
  }

  /** `.ambiguous-<ts>.jsonl` files already parked for `stem` — the on-disk
   *  record that a shared stable stem was quarantined. Names only, sorted. */
  quarantinedNamesFor(stem: string, names: readonly string[] = this.dirNames()): string[] {
    const archivePrefix = `_archive_${stem}_`;
    return names.filter((n) => {
      if (n.startsWith(`${stem}.`) && AMBIGUOUS_REMAINDER_RE.test(n.slice(stem.length))) return true;
      if (!n.startsWith(archivePrefix)) return false;
      const rest = n.slice(archivePrefix.length);
      const month = ARCHIVE_MONTH_RE.exec(rest);
      return month !== null && AMBIGUOUS_REMAINDER_RE.test(rest.slice(month[0].length));
    }).sort();
  }

  readSetForStem(stem: string): { files: TranscriptReadFile[]; hasSidecars: boolean; listed: boolean } {
    // ONE listing for the whole family. Resolving each archive's sidecars with
    // its own `readdirSync` made this O(archives) directory scans per search.
    const listing = this.listDir();
    const names = listing ?? [];
    const files: TranscriptReadFile[] = [{ path: join(this.dir, `${stem}.jsonl`), sidecar: false }];
    for (const sidecar of this.legacySidecarsFor(stem, names).reverse()) {
      files.push({ path: sidecar, sidecar: true });
    }
    for (const month of familyMonths(stem, names)) {
      const base = `_archive_${stem}_${month}`;
      const archive = join(this.dir, `${base}.jsonl`);
      if (existsSync(archive)) files.push({ path: archive, sidecar: false });
      for (const sidecar of this.legacySidecarsFor(base, names).reverse()) {
        files.push({ path: sidecar, sidecar: true });
      }
    }
    // `listed: false`: the directory could not be listed, so the archives (and
    // sidecars) are missing from `files`, not absent. A reader that must know
    // it saw everything asks this (readTranscriptSeqRange).
    return { files, hasSidecars: files.some((file) => file.sidecar), listed: listing !== undefined };
  }

  /** The sessions directory, or `[]` when it cannot be listed. Every caller
   *  treats an unlistable directory as "nothing there", which is the same
   *  degradation the readers and the migration already make. */
  dirNames(): string[] {
    return this.listDir() ?? [];
  }

  /** The sessions directory's names, or undefined when it cannot be listed. */
  listDir(): string[] | undefined {
    try {
      return readdirSync(this.dir);
    } catch {
      return undefined;
    }
  }

  /**
   * Every file named after `from` that has to end up named after `to`: the
   * active file, its read-only sidecars, then each rotation archive and its own
   * sidecars. Exactly `transcriptReadSet`'s coverage, which is the point — a
   * file a reader can see and a migration cannot is a file that goes missing.
   */
  transcriptFamilyMoves(from: string, to: string): { from: string; base: string; sidecarOnly: boolean }[] {
    const moves: { from: string; base: string; sidecarOnly: boolean }[] = [];
    const names = this.dirNames();
    const active = join(this.dir, `${from}.jsonl`);
    if (existsSync(active)) moves.push({ from: active, base: to, sidecarOnly: false });
    for (const sidecar of this.legacySidecarsFor(from, names)) {
      moves.push({ from: sidecar, base: to, sidecarOnly: true });
    }
    // Months from BOTH sources (`familyMonths`): a month can have a sidecar and
    // no archive of its own (the archive was carried on an earlier pass and the
    // sidecar landed beside it, then the archive moved again), and iterating only
    // the canonical archives would leave that sidecar behind under the old name
    // where nothing reads it.
    for (const month of familyMonths(from, names)) {
      const base = `_archive_${to}_${month}`;
      const archive = join(this.dir, `_archive_${from}_${month}.jsonl`);
      if (existsSync(archive)) moves.push({ from: archive, base, sidecarOnly: false });
      for (const sidecar of this.legacySidecarsFor(`_archive_${from}_${month}`, names)) {
        moves.push({ from: sidecar, base, sidecarOnly: true });
      }
    }
    return moves;
  }

  /**
   * THE ONE RENAME THE WHOLE MIGRATION IS BUILT OUT OF.
   *
   * `from` lands on `<base>.jsonl` when that name is free, and on a fresh
   * `<base>.legacy-<ts>.jsonl` read-only sidecar when it is not. Returns the
   * basename it landed on, or null when nothing moved.
   *
   * THE DESTINATION BEING TAKEN IS THE INTERESTING CASE, and it is reached by a
   * migration that was deferred (transcript lock held, EACCES) while the message
   * that triggered it went on to `append()` under the new name. Refusing there is
   * what stranded the whole pre-migration history — on disk, reachable from no
   * read path. MERGING the two files is what the previous version did, and every
   * defect review found lived in the merge: a second process's `append()` erased
   * between the merge's read and its rename, `seq` shifted under rotation's
   * "already archived" dedupe, a pass that died half-applied and duplicated
   * records on re-run, offsets recomputed after an interrupted run. One more
   * rename has none of those states.
   *
   * `sidecarOnly` is for a source that is ALREADY a sidecar: it must never be
   * promoted into a writable name.
   */
  carryOntoBase(from: string, base: string, sidecarOnly: boolean): string | null {
    if (!sidecarOnly) {
      const to = join(this.dir, `${base}.jsonl`);
      const outcome = this.moveWithoutClobber(from, to);
      if (outcome === "moved") return basename(to);
      if (outcome === "gone") return null;
      // "taken" — fall through to the sidecar name.
    }
    // OUR OWN INTERRUPTED CLAIM FIRST. `link` to `<base>.legacy-T1.jsonl`
    // succeeding and the `unlink` of the source not running is a reachable crash
    // point (and `moveWithoutClobber` only recognises it for the ONE name it was
    // asked about), so a retry in a later second used to claim
    // `<base>.legacy-T2.jsonl` and leave BOTH of them readable — every record in
    // that file then read twice, forever, because sidecars are never rewritten.
    // The source's device+inode identifies the sidecar it already landed on, and
    // the only work left is the `unlink`.
    for (const sidecar of this.legacySidecarsFor(base)) {
      if (sidecar === from) continue;
      const same = sameFileOnDisk(from, sidecar);
      if (same === "missing-source") return null;
      if (same !== "same") continue;
      unlinkIfPresent(from);
      return basename(sidecar);
    }

    // CLAIMED BY THE MOVE ITSELF, not picked and then used. A free name is only
    // free until another process takes it, and every sidecar is the single copy
    // of the history inside it.
    const ts = fileTimestamp();
    for (let n = 0; n < 100; n++) {
      const name = n === 0 ? `${base}.legacy-${ts}.jsonl` : `${base}.legacy-${ts}-${n}.jsonl`;
      const outcome = this.moveWithoutClobber(from, join(this.dir, name));
      if (outcome === "moved") return name;
      if (outcome === "gone") return null;
    }
    log.error(
      { from, base },
      "Could not find a free legacy-sidecar name beside the transcript; the file is left where it is and the "
      + "migration will be retried",
    );
    return null;
  }

  /**
   * Move `from` to `to` WITHOUT EVER OVERWRITING `to`, atomically.
   *
   * `existsSync(to)` then `renameSync(from, to)` is a check-then-act with a
   * window in it, and the window is reachable: `append()` in another process
   * (`tomo lcm search --channel-key`, or any CLI that builds its own store) creates `to` between the two calls, and `rename` then
   * replaces that brand-new live transcript with the legacy file, silently. A
   * `link` cannot do that — it fails with EEXIST if the name is taken — so the
   * move is `link` then `unlink`, and the destination's existence is decided by
   * the kernel rather than by a stat we took a moment ago.
   *
   * CRASHING BETWEEN THE TWO LEAVES BOTH NAMES ON ONE INODE, which is a state
   * this converges on: the re-run's `link` fails EEXIST, the inodes match, and
   * the only work left is the `unlink`. (Under the old rename it looked like
   * "the destination is taken", so the re-run made a SIDECAR out of the same
   * bytes and every record in the file was read twice.)
   *
   * Filesystems without hard links (FAT/exFAT over a fuse mount, some network
   * mounts) report EPERM / ENOSYS / ENOTSUP / EOPNOTSUPP; EXDEV means the two
   * names are not even on one filesystem. There the old check-then-rename is the
   * only thing available, so it is used — and the whole-filesystem answers latch,
   * so the fallback is decided once rather than probed per file. Which mode is
   * in use is logged once, because the fallback carries the race the rest of this
   * does not.
   */
  moveWithoutClobber(from: string, to: string): "moved" | "taken" | "gone" {
    if (this.carryMode !== "rename") {
      try {
        linkSync(from, to);
        this.noteCarryMode("link", true);
        unlinkIfPresent(from);
        return "moved";
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (code === "ENOENT") return "gone";
        if (code === "EEXIST") {
          // Still the link path, and still proof that this filesystem links.
          this.noteCarryMode("link", true);
          const same = sameFileOnDisk(from, to);
          if (same === "missing-source") return "gone";
          if (same === "same") {
            // Our own interrupted move. Finish it; nothing is copied or merged.
            unlinkIfPresent(from);
            return "moved";
          }
          return "taken";
        }
        if (code !== "EPERM" && code !== "ENOSYS" && code !== "EXDEV" && code !== "ENOTSUP" && code !== "EOPNOTSUPP") {
          throw err;
        }
        // EPERM can be about this one file (an immutable flag, a restricted
        // directory), so it does not latch; the rest are properties of the
        // filesystem and do.
        this.noteCarryMode("rename", code !== "EPERM");
      }
    }
    if (existsSync(to)) return "taken";
    return renameIfPresent(from, to) ? "moved" : "gone";
  }

  /** Say which move primitive is in use, once per mode. `latch` is for the
   *  filesystem-wide answers only — a per-file EPERM must not disable hard links
   *  for every other transcript in the directory. */
  private noteCarryMode(mode: "link" | "rename", latch: boolean): void {
    if (latch) this.carryMode = mode;
    if (this.carryModeLogged === mode) return;
    this.carryModeLogged = mode;
    if (mode === "link") {
      log.debug(
        { dir: this.dir },
        "Transcript migration moves files with link+unlink: a destination that appears mid-move cannot be overwritten",
      );
      return;
    }
    log.warn(
      { dir: this.dir },
      "Transcript migration is falling back to check-then-rename: this filesystem would not hard-link a transcript. "
      + "A destination created by another process between the check and the rename can still be overwritten there",
    );
  }
}
