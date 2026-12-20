import { existsSync, linkSync, readdirSync } from "node:fs";
import { basename, join } from "node:path";
import { isEnoent } from "../fs-utils.js";
import { log } from "../logger.js";
import { renameIfPresent, sameFileOnDisk, unlinkIfPresent, type TranscriptReadFile } from "./store-support.js";
import {
  AMBIGUOUS_REMAINDER_RE, ARCHIVE_MONTH_RE, LEGACY_SIDECAR_REMAINDER_RE, familyMonths, fileTimestamp,
} from "./transcript-names.js";

/**
 * The transcript files of one sessions directory, by filename stem: which
 * files belong to a stem's family (the active file, rotation archives,
 * read-only legacy sidecars, parked quarantines), what a read covers, what a
 * writer may touch, and the one move a re-key or the legacy migration is built
 * from, which never overwrites its destination.
 *
 * Nothing here knows a session key: the store maps a key to its stem (running
 * the legacy migration first), then asks here.
 */
export class TranscriptFiles {
  /**
   * The move primitive, once the filesystem has answered whether it can
   * hard-link a transcript (see `moveWithoutClobber`). Null until then.
   */
  private carryMode: "link" | "rename" | null = null;
  private carryModeLogged: "link" | "rename" | null = null;

  constructor(private readonly dir: string) {}

  /** Monthly rotation archive paths for a filename stem, newest month first.
   *  By stem, not key, so the migration can list the legacy set.
   *
   *  The writer's list, narrower than `transcriptReadSet`: rotation appends to
   *  what this returns and `migrateSessionKeyLocked` renames it. The strict
   *  remainder test keeps out another key's archives (`dm:a` is a prefix of
   *  `dm:ab`) and the read-only `.legacy-` sidecars and `.ambiguous-`
   *  quarantines. */
  archivesForStem(stem: string, names: readonly string[] = this.dirNames()): string[] {
    const prefix = `_archive_${stem}_`;
    return names
      .filter((n) => n.startsWith(prefix) && /^\d{4}-\d{2}\.jsonl$/.test(n.slice(prefix.length)))
      .sort()
      .reverse()
      .map((n) => join(this.dir, n));
  }

  /**
   * Read-only legacy sidecars for one filename base (`<stem>` for the active
   * file, `_archive_<stem>_<YYYY-MM>` for a rotation archive), oldest first by
   * the timestamp in the name.
   *
   * Matched by prefix plus an anchored remainder, not a built regex: a
   * migrated stem contains a `.` (`<legacy>.<hash>`) that a pattern would read
   * as a wildcard.
   */
  legacySidecarsFor(base: string, names: readonly string[] = this.dirNames()): string[] {
    const prefix = `${base}.legacy-`;
    return names
      .filter((n) => n.startsWith(prefix) && LEGACY_SIDECAR_REMAINDER_RE.test(n.slice(base.length)))
      .sort()
      .map((n) => join(this.dir, n));
  }

  /** `.ambiguous-<ts>.jsonl` files already parked for `stem`: the on-disk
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
    // One listing for the whole family, not one per archive.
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
    // `listed: false`: the directory could not be listed, so archives and
    // sidecars are missing from `files`, not absent. A reader that must know it
    // saw everything checks this (readTranscriptSeqRange).
    return { files, hasSidecars: files.some((file) => file.sidecar), listed: listing !== undefined };
  }

  /** The sessions directory's names; `[]` only when it does not exist. Any
   *  other failure throws: what a mover carries, parks or calls settled must
   *  not be decided off a listing it never got. */
  dirNames(): string[] {
    try {
      return readdirSync(this.dir);
    } catch (err) {
      if (isEnoent(err)) return [];
      throw err;
    }
  }

  /** `dirNames`, or undefined when the directory exists and cannot be listed:
   *  for a reader that can fall back to the files it names without a listing. */
  listDir(): string[] | undefined {
    try {
      return this.dirNames();
    } catch {
      return undefined;
    }
  }

  /**
   * Every file named after `from` that has to end up named after `to`: the
   * active file, its sidecars, then each rotation archive and its sidecars.
   * Exactly `transcriptReadSet`'s coverage: a file a reader sees and a
   * migration does not would be left behind.
   */
  transcriptFamilyMoves(from: string, to: string): { from: string; base: string; sidecarOnly: boolean }[] {
    const moves: { from: string; base: string; sidecarOnly: boolean }[] = [];
    const names = this.dirNames();
    const active = join(this.dir, `${from}.jsonl`);
    if (existsSync(active)) moves.push({ from: active, base: to, sidecarOnly: false });
    for (const sidecar of this.legacySidecarsFor(from, names)) {
      moves.push({ from: sidecar, base: to, sidecarOnly: true });
    }
    // `familyMonths` includes months that have only a sidecar left (the archive
    // moved on in an earlier pass); iterating only canonical archives would
    // strand that sidecar under the old name, where nothing reads it.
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
   * The one move the migration is built from. `from` lands on `<base>.jsonl`
   * when that name is free, else on a fresh read-only
   * `<base>.legacy-<ts>.jsonl` sidecar. Returns the basename it landed on, or
   * null when nothing moved.
   *
   * The destination is taken when a deferred migration's triggering message
   * already went on to `append()` under the new name. Refusing would strand the
   * old history where no reader looks; merging the two files is unsafe against
   * a concurrent `append()`, rotation's dedupe and an interrupted run. A rename
   * to a sidecar has none of those states.
   *
   * `sidecarOnly`: the source is already a sidecar and must never be promoted
   * to a writable name.
   */
  carryOntoBase(from: string, base: string, sidecarOnly: boolean): string | null {
    if (!sidecarOnly) {
      const to = join(this.dir, `${base}.jsonl`);
      const outcome = this.moveWithoutClobber(from, to);
      if (outcome === "moved") return basename(to);
      if (outcome === "gone") return null;
      // "taken": fall through to a sidecar name.
    }
    // First finish our own interrupted claim. A crash after `link` to
    // `<base>.legacy-T1.jsonl` and before the source's `unlink` leaves the source
    // on a sidecar's inode; `moveWithoutClobber` only recognises that for the
    // one name it was given, so a retry in a later second would claim `-T2` and
    // every record would be read twice, for good (sidecars are never
    // rewritten). The same device+inode finds the sidecar; only `unlink` is left.
    for (const sidecar of this.legacySidecarsFor(base)) {
      if (sidecar === from) continue;
      const same = sameFileOnDisk(from, sidecar);
      if (same === "missing-source") return null;
      if (same !== "same") continue;
      unlinkIfPresent(from);
      return basename(sidecar);
    }

    // The name is claimed by the move itself, not checked first: a free name is
    // free only until another process takes it, and each sidecar is the only
    // copy of its history.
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
   * Move `from` to `to` atomically, never overwriting `to`.
   *
   * Check-then-rename has a reachable window: `append()` in another process
   * (any CLI that builds its own store, e.g. `tomo lcm search --channel-key`)
   * can create `to` between the two calls, and the rename then silently
   * replaces that live transcript. `link` fails with EEXIST instead, so the
   * move is `link` then `unlink`, and the kernel decides whether `to` exists.
   *
   * A crash between the two leaves both names on one inode. A re-run converges:
   * `link` fails EEXIST, the inodes match, and only the `unlink` is left.
   *
   * Filesystems without hard links (FAT/exFAT over fuse, some network mounts)
   * report EPERM, ENOSYS, ENOTSUP or EOPNOTSUPP; EXDEV means the names are on
   * different filesystems. There check-then-rename is the only option. The
   * filesystem-wide answers latch, so the fallback is decided once, and the
   * mode in use is logged once because the fallback keeps the race.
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

  /** Log which move primitive is in use, once per mode. `latch` only for the
   *  filesystem-wide answers: a per-file EPERM must not disable hard links for
   *  every other transcript in the directory. */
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
