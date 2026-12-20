// Held by every compaction-archive appender and by the image strip around its
// final check-and-rename: an append between the two would go to the old inode.
import { basename, dirname, join } from "node:path";
import { withFileLockSync, type FileLockOptions } from "../file-lock.js";

/** A dot-directory beside the archive, so no `_archive_` listing ever sees it. */
export function archiveLockPath(archivePath: string): string {
  return join(dirname(archivePath), `.${basename(archivePath)}.lock`);
}

/** Run `fn` (synchronous: open, write, close) with the archive's lock held. */
export function withArchiveLockSync<T>(archivePath: string, fn: () => T, opts?: FileLockOptions): T {
  // Never reclaimed from a live owner: a stolen lock is the lost append it prevents.
  return withFileLockSync(archiveLockPath(archivePath), fn, { neverReclaimLiveOwner: true, ...opts });
}
