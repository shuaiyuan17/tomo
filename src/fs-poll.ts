import { lstatSync } from "node:fs";

/**
 * Change detection by polling, for the daemon's long-lived "has this
 * changed?" questions. Not fs.watch: on macOS that is FSEvents, whose
 * `close()` blocks the calling thread until FSEvents answers (hundreds of ms
 * per watcher, seconds on a loaded machine), and the daemon closes on its
 * main thread at shutdown. A poll costs a few lstat calls a tick and stops by
 * clearing a timer.
 *
 * What a poll cannot see: a change undone before the next tick (a file made
 * and removed within one interval), and an in-place rewrite of the same size
 * whose mtime and ctime equal those of the write a poll last read. That takes
 * whole-second timestamps (HFS+, some network filesystems: a second write in
 * the same second, after a poll read the first); on APFS and ext4 it cannot
 * happen in practice. Replacing a file by rename always shows, as a new inode.
 */

/**
 * One path's identity and content stamp, not following a link; "-" when
 * nothing is there. Throws when the path cannot be looked at (EACCES, EIO):
 * unreadable is not missing, and a poll that throws changes nothing.
 */
export function pathStamp(path: string): string {
  try {
    const s = lstatSync(path, { bigint: true });
    // Mode is left out: a chmod moves ctime.
    return `${s.ino}:${s.size}:${s.mtimeNs}:${s.ctimeNs}`;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return "-";
    throw error;
  }
}

interface PollForChangesOptions {
  intervalMs: number;
  /** Cheap and synchronous; equal strings mean nothing changed. */
  signature: () => string;
  onChange: () => void;
}

/**
 * Calls `onChange` when `signature()` differs from the last one read; the
 * read at call time is the baseline, so what is already there is not a
 * change. A poll that throws (cannot tell) changes nothing and the next tick
 * reads again; if even the baseline could not be read, the first read that
 * works counts as a change, since nobody has looked yet. The next poll is
 * armed only after one ends, so a slow poll never overlaps the next. The
 * timer is unref'd. Returns stop: nothing fires after it.
 */
export function pollForChanges({ intervalMs, signature, onChange }: PollForChangesOptions): () => void {
  let last: string | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stopped = false;
  try { last = signature(); } catch { /* unknown: the first read that works is a change */ }
  const arm = () => {
    timer = setTimeout(tick, intervalMs);
    timer.unref?.();
  };
  const tick = () => {
    timer = undefined;
    try {
      const next = signature();
      const changed = next !== last;
      last = next;
      if (changed) onChange();
    } catch { /* next tick */ }
    if (!stopped) arm();
  };
  arm();
  return () => {
    stopped = true;
    clearTimeout(timer);
  };
}
