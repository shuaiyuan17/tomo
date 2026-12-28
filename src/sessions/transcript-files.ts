import { existsSync, linkSync, readdirSync, statSync } from "node:fs";
import { basename, join } from "node:path";
import { isEnoent } from "../fs-utils.js";
import { log } from "../logger.js";
import { renameIfPresent, sameFileOnDisk, unlinkIfPresent, type TranscriptReadFile } from "./store-support.js";
import {
  AMBIGUOUS_REMAINDER_RE, ARCHIVE_MONTH_RE, LEGACY_SIDECAR_REMAINDER_RE, familyMonths, fileTimestamp,
} from "./transcript-names.js";

/**
 * The transcript files of one sessions directory, by filename stem: a stem's
 * family, what a read covers, what a writer may touch, and the move that never
 * overwrites its destination. Knows no session key.
 */
export class TranscriptFiles {
  /** Null until the filesystem has answered whether it can hard-link. */
  private carryMode: "link" | "rename" | null = null;
  private carryModeLogged: "link" | "rename" | null = null;

  constructor(private readonly dir: string) {}

  /**
   * Newest month first. The writer's list, narrower than the read set: the
   * strict remainder test keeps out another key's archives (`dm:a` is a prefix
   * of `dm:ab`), sidecars and quarantines.
   */
  archivesForStem(stem: string, names: readonly string[] = this.dirNames()): string[] {
    const prefix = `_archive_${stem}_`;
    return names
      .filter((n) => n.startsWith(prefix) && /^\d{4}-\d{2}\.jsonl$/.test(n.slice(prefix.length)))
      .sort()
      .reverse()
      .map((n) => join(this.dir, n));
  }

  /** Oldest first. Matched by prefix, not a built regex: a migrated stem's `.` would be a wildcard. */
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
    // `listed: false`: archives and sidecars are missing from `files`, not absent.
    return { files, hasSidecars: files.some((file) => file.sidecar), listed: listing !== undefined };
  }

  /** `[]` only when the directory does not exist; any other failure throws, so nothing is decided off a listing never got. */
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
   * Exactly the read set's coverage: a file a reader sees and a migration
   * misses would be left behind. Throws when a file cannot be told present or
   * absent (only ENOENT is absent): a family read as empty would be re-keyed
   * without its history.
   */
  transcriptFamilyMoves(from: string, to: string): { from: string; base: string; sidecarOnly: boolean }[] {
    const moves: { from: string; base: string; sidecarOnly: boolean }[] = [];
    const names = this.dirNames();
    const present = (path: string) => statSync(path, { throwIfNoEntry: false }) !== undefined;
    const active = join(this.dir, `${from}.jsonl`);
    if (present(active)) moves.push({ from: active, base: to, sidecarOnly: false });
    for (const sidecar of this.legacySidecarsFor(from, names)) {
      moves.push({ from: sidecar, base: to, sidecarOnly: true });
    }
    // Including months with only a sidecar left, or that sidecar would be stranded under the old name.
    for (const month of familyMonths(from, names)) {
      const base = `_archive_${to}_${month}`;
      const archive = join(this.dir, `_archive_${from}_${month}.jsonl`);
      if (present(archive)) moves.push({ from: archive, base, sidecarOnly: false });
      for (const sidecar of this.legacySidecarsFor(`_archive_${from}_${month}`, names)) {
        moves.push({ from: sidecar, base, sidecarOnly: true });
      }
    }
    return moves;
  }

  /**
   * `from` lands on `<base>.jsonl` when free, else on a fresh read-only
   * `.legacy-<ts>` sidecar (the triggering message may already have appended
   * under the new name; merging is unsafe against concurrent appends and
   * rotation). Returns the basename landed on, or null. A `sidecarOnly`
   * source is never promoted to a writable name.
   */
  carryOntoBase(from: string, base: string, sidecarOnly: boolean): string | null {
    if (!sidecarOnly) {
      const to = join(this.dir, `${base}.jsonl`);
      const outcome = this.moveWithoutClobber(from, to);
      if (outcome === "moved") return basename(to);
      if (outcome === "gone") return null;
      // "taken": fall through to a sidecar name.
    }
    // Finish our own interrupted claim first: a source left on a sidecar's
    // inode would otherwise be claimed again under a later name and read twice
    // for good. The same device+inode finds it; only `unlink` is left.
    for (const sidecar of this.legacySidecarsFor(base)) {
      if (sidecar === from) continue;
      const same = sameFileOnDisk(from, sidecar);
      if (same === "missing-source") return null;
      if (same !== "same") continue;
      unlinkIfPresent(from);
      return basename(sidecar);
    }

    // Claimed by the move itself, not checked first: each sidecar is the only copy of its history.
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
   * `link` then `unlink`, never check-then-rename: another process's
   * `append()` could create `to` in between and the rename would replace it.
   * A crash between the two converges on re-run (EEXIST, same inode). Without
   * hard links (EPERM, ENOSYS, ENOTSUP, EOPNOTSUPP, or EXDEV) it falls back to
   * check-then-rename, latched per filesystem and logged once, since the
   * fallback keeps the race.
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
        // EPERM can be about one file (an immutable flag), so it does not latch.
        this.noteCarryMode("rename", code !== "EPERM");
      }
    }
    if (existsSync(to)) return "taken";
    return renameIfPresent(from, to) ? "moved" : "gone";
  }

  /** `latch` only for filesystem-wide answers: a per-file EPERM must not disable hard links everywhere. */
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
