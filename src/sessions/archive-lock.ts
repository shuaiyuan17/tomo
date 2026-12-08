// The lock every writer of a compaction archive (`_archive_<sdkSessionId>.jsonl`)
// holds around its append, and the image strip holds around its final
// check-and-rename (src/sessions/archive-image-strip.ts). Without it an append
// landing between the strip's last check and its rename would be written to
// the old inode and lost with it.
import { basename, dirname, join } from "node:path";
import { withFileLockSync, type FileLockOptions } from "../file-lock.js";

/** A dot-directory beside the archive, so no `_archive_` listing ever sees it. */
export function archiveLockPath(archivePath: string): string {
  return join(dirname(archivePath), `.${basename(archivePath)}.lock`);
}

/** Run `fn` (synchronous: open, write, close) with the archive's lock held. */
export function withArchiveLockSync<T>(archivePath: string, fn: () => T, opts?: FileLockOptions): T {
  // Never reclaimed from a live owner on this host, however long it holds it:
  // a stolen lock is exactly the lost append it exists to prevent. A dead
  // owner's lock is still reclaimed at once.
  return withFileLockSync(archiveLockPath(archivePath), fn, { neverReclaimLiveOwner: true, ...opts });
}
