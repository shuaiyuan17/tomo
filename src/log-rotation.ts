import { createReadStream, createWriteStream, fstatSync, linkSync, mkdirSync, openSync, closeSync, readdirSync, readFileSync, renameSync, statSync, unlinkSync, writeSync, type Stats } from "node:fs";
import { basename, dirname, join } from "node:path";
import { pipeline } from "node:stream/promises";
import { createGzip } from "node:zlib";
import { isPidAlive } from "./file-lock.js";
import { isEnoent } from "./fs-utils.js";
import { errorMessage } from "./error-text.js";
import { sleep } from "./sleep.js";

/**
 * Size-based rotation for the daemon log (`~/.tomo/logs/tomo.log`).
 *
 * Layout, newest first:
 *   tomo.log        the live file, the one every reader (`tomo logs`, the
 *                   watch tail, scripts that `tail` / `grep` it) opens;
 *   tomo.log.1      the previous file, kept plain so a reader that needs a
 *                   little more than the live file holds can still `tail` it;
 *   tomo.log.2.gz … tomo.log.<keep>.gz   older files, gzipped.
 * An oversized `.1` (the first rotation of a log that was never rotated, or a
 * lowered limit) is gzipped too, as `tomo.log.1.gz`.
 *
 * How a rotation keeps every line and never writes into a removed file:
 *  - the live file is renamed, never copied and truncated: the open
 *    descriptor follows the inode, so whatever is still buffered or in flight
 *    lands whole in `.1`, and only then does the destination reopen the path
 *    (sonic-boom's `reopen` waits for a write in progress before it switches);
 *  - the file deleted at the far end is `.<keep>`, which nothing has had open
 *    since it stopped being the live file several rotations ago;
 *  - another process appending to the same path (O_APPEND keeps its lines
 *    whole) is seen by `check()`: a path whose inode is no longer the one this
 *    stream holds was rotated or removed by someone else, so this stream
 *    reopens instead of writing on into the renamed or deleted file. The
 *    rotation itself and every compression run under a lock file next to the
 *    log, so two processes never shift the same files at once.
 *
 * The stream never logs through pino (it is pino's destination): a failure is
 * one line on stderr (the launchd error log), then quiet until a rotation
 * succeeds again.
 */

export interface LogRotationLimits {
  /** Rotate once the live file reaches this many bytes. */
  maxBytes: number;
  /** Rotated files kept (`.1` … `.<keep>`); older ones are deleted. At least 1. */
  keep: number;
}

/** How often the path is stat'ed for size and identity. */
const LOG_CHECK_INTERVAL_MS = 30_000;
/** A `.1` larger than this many limits is gzipped right away instead of kept plain. */
const OVERSIZE_FACTOR = 2;
/** A rotation lock older than this is taken over even if its holder still runs. */
const LOCK_STALE_MS = 15 * 60_000;
/** Longest wait for the reopened file before compressing anyway. */
const READY_FALLBACK_MS = 5_000;
/** Least time between two size checks triggered by writes. */
const WRITE_CHECK_MIN_GAP_MS = 1_000;

/** The part of a sonic-boom destination this needs. */
export interface ReopenableDestination {
  write(chunk: string): boolean;
  reopen(file?: string): void;
  /** sonic-boom's public descriptor field (its typings omit it): -1 while opening or after a failed open. */
  fd?: number;
  /** sonic-boom's saved path: still null when its first open failed, and then its reopen() refuses. */
  file?: string | null;
  once(event: "ready", listener: () => void): unknown;
  on?(event: "error" | "ready", listener: (err?: Error) => void): unknown;
  flush?(cb?: (err?: Error | null) => void): void;
  flushSync?(): void;
  end?(): void;
}

export interface RotatingLogFileOptions {
  checkIntervalMs?: number;
  /** Where the stream reports its own failures. Defaults to process.stderr. */
  report?: (line: string) => void;
  /** Liveness of a lock holder. Defaults to `isPidAlive`. */
  isAlive?: (pid: number) => boolean;
  now?: () => number;
  /**
   * A rotated file is compressed (and so unlinked) only once nothing has
   * written to it for this long: another process still holding the old file
   * notices the rotation at its next check and reopens, and its last lines
   * must land before the plain file goes. Defaults to two check intervals.
   */
  settleMs?: number;
}

const ROTATED_RE = /^(.*)\.(\d+)(\.gz)?$/;

/** A rotated sibling of `path`: its index and whether it is gzipped. */
interface Rotated { index: number; gz: boolean; name: string }

/** Throws when the folder exists and cannot be listed: a rotation must not take that as "no .1 yet". */
export function listRotated(path: string): Rotated[] {
  const base = basename(path);
  let names: string[];
  try {
    names = readdirSync(dirname(path));
  } catch (err) {
    if (isEnoent(err)) return [];
    throw err;
  }
  const out: Rotated[] = [];
  for (const name of names) {
    const m = ROTATED_RE.exec(name);
    if (!m || m[1] !== base) continue;
    const index = Number(m[2]);
    if (!Number.isSafeInteger(index) || index < 1) continue;
    out.push({ index, gz: m[3] === ".gz", name });
  }
  return out.sort((a, b) => a.index - b.index || Number(a.gz) - Number(b.gz));
}

export class RotatingLogFile {
  private limits: LogRotationLimits | null = null;
  /** Approximate bytes in the live file (string lengths since the last stat); `check()` corrects it. */
  private bytes = 0;
  private timer: ReturnType<typeof setInterval> | undefined;
  private compressing: Promise<void> | undefined;
  /** A rotation was due while a compression ran; done when it finishes. */
  private rotateAfterCompress = false;
  private failing = false;
  private lastCheckAt = 0;
  /** Rotations whose reopened file is not ready yet (their compression waits for it). */
  private waitingForReopen = 0;
  /** The descriptor held when this stream last asked for a reopen, until that reopen lands. */
  private reopenFrom: number | null = null;
  private reopenAt = 0;
  private readonly lockPath: string;
  private readonly report: (line: string) => void;
  private readonly isAlive: (pid: number) => boolean;
  private readonly now: () => number;
  private readonly settleMs: number;
  /** The destination's open failed and it holds no descriptor: writes are dropped until a reopen succeeds. */
  private openFailed = false;
  private settleTimer: ReturnType<typeof setTimeout> | undefined;

  constructor(readonly path: string, private readonly dest: ReopenableDestination, options: RotatingLogFileOptions = {}) {
    this.lockPath = `${path}.rotate-lock`;
    this.report = options.report ?? ((line) => { try { process.stderr.write(line.endsWith("\n") ? line : `${line}\n`); } catch { /* nowhere left */ } });
    this.isAlive = options.isAlive ?? isPidAlive;
    this.now = options.now ?? Date.now;
    // A failed open leaves sonic-boom with no descriptor, and a write then
    // throws inside it and leaves it stuck mid-write, so that it could never
    // reopen. Stop writing to it until it has a file again.
    dest.on?.("error", () => { if (typeof dest.fd !== "number" || dest.fd < 0) this.openFailed = true; });
    dest.on?.("ready", () => { this.openFailed = false; });
    try { this.bytes = statSync(path).size; } catch { this.bytes = 0; }
    const interval = options.checkIntervalMs ?? LOG_CHECK_INTERVAL_MS;
    this.settleMs = options.settleMs ?? 2 * LOG_CHECK_INTERVAL_MS;
    if (interval > 0) {
      this.timer = setInterval(() => this.check(), interval);
      this.timer.unref?.();
    }
  }

  /**
   * Turn rotation on (or change its limits). Until this is called the stream
   * only follows the path (reopens after someone else rotated it), so a CLI
   * process that happens to log to the same file never rotates it with
   * limits that are not the configured ones. Checks the size at once: a log
   * already over the limit rotates now.
   */
  configure(limits: LogRotationLimits | null): void {
    this.limits = limits ? { maxBytes: Math.max(1, Math.floor(limits.maxBytes)), keep: Math.max(1, Math.floor(limits.keep)) } : null;
    this.check();
    if (this.limits) this.compressBacklog();
  }

  write(chunk: string): boolean {
    if (this.openFailed) {
      this.fail("open", new Error("the log file could not be opened; lines are dropped until it can"));
      if (this.now() - this.lastCheckAt >= WRITE_CHECK_MIN_GAP_MS) this.check();
      return false;
    }
    let ok: boolean;
    try {
      ok = this.dest.write(chunk);
    } catch (err) {
      // sonic-boom throws synchronously when it has no descriptor (its open
      // failed, e.g. on a full disk). A log line is never worth the daemon:
      // drop it, say so once, and let check() try to open the file again.
      this.fail("write", err);
      return false;
    }
    this.bytes += chunk.length;
    // Throttled: while a rotation cannot happen (another process holds the
    // lock, the disk refuses the rename) this must not stat on every line.
    if (this.limits && this.bytes >= this.limits.maxBytes && this.now() - this.lastCheckAt >= WRITE_CHECK_MIN_GAP_MS) this.check();
    return ok;
  }

  flush(cb?: (err?: Error | null) => void): void {
    if (this.dest.flush) this.dest.flush(cb);
    else cb?.();
  }

  flushSync(): void { this.dest.flushSync?.(); }

  end(): void { this.stop(); this.dest.end?.(); }

  /** Stop the periodic check (the destination stays open). */
  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    if (this.settleTimer) clearTimeout(this.settleTimer);
    this.settleTimer = undefined;
  }

  /** Resolves once no compression is running (tests, shutdown). */
  async idle(): Promise<void> {
    while (this.compressing || this.waitingForReopen > 0) {
      if (this.compressing) await this.compressing;
      else await sleep(5);
    }
  }

  /**
   * Stat the path: reopen if it is no longer the file this stream writes
   * (rotated or removed by another process, or by hand), rotate if it is over
   * the limit.
   */
  check(): void {
    this.lastCheckAt = this.now();
    // Still opening (at start, or after a reopen): the path may not exist
    // yet, and that is not someone else's doing.
    const fd = this.dest.fd;
    if (this.reopenInFlight()) return;
    if (typeof fd === "number" && fd < 0) {
      // Normally still opening; if the open failed, try again.
      if (this.openFailed) this.recoverFailedOpen();
      return;
    }
    let st: Stats;
    try {
      st = statSync(this.path);
    } catch {
      // Removed under us: writing on would go into a deleted file.
      this.reopen();
      this.bytes = 0;
      return;
    }
    if (!this.holds(st)) {
      this.reopen();
      this.bytes = 0;
      return;
    }
    this.bytes = st.size;
    if (this.limits && st.size >= this.limits.maxBytes) this.rotate();
  }

  /** True when the destination's descriptor is the file at `path` (or is still opening). */
  private holds(st: Stats): boolean {
    const fd = this.dest.fd;
    if (typeof fd !== "number" || fd < 0) return true;
    try {
      const own = fstatSync(fd);
      return own.ino === st.ino && own.dev === st.dev;
    } catch {
      return false;
    }
  }

  /**
   * Reopen the path, once: while a reopen is in flight (the new file may not
   * exist yet) a second one would only queue another open behind it.
   */
  private reopen(): void {
    if (this.reopenInFlight()) return;
    const from = this.dest.fd;
    this.reopenFrom = typeof from === "number" ? from : -1;
    this.reopenAt = this.now();
    try {
      this.dest.reopen();
    } catch (err) {
      this.reopenFrom = null;
      this.fail("reopen", err);
    }
  }

  /**
   * Give a destination whose open failed a descriptor directly. Not through
   * sonic-boom's reopen(): with no saved path it throws, and once the new
   * file is open it closes the old descriptor, which here is -1: a
   * synchronous ERR_OUT_OF_RANGE inside an event listener. Nothing was
   * written to it meanwhile (write() drops lines while the open is failed),
   * so it has no buffered data and is not mid-write: handing it an fd is all
   * a successful open would have done.
   */
  private recoverFailedOpen(): void {
    try {
      mkdirSync(dirname(this.path), { recursive: true });
      const fd = openSync(this.path, "a", 0o600);
      this.dest.file = this.path;
      this.dest.fd = fd;
      this.openFailed = false;
      this.bytes = fstatSync(fd).size;
    } catch (err) {
      this.fail("open", err);
    }
  }

  /**
   * True while a reopen this stream asked for is still opening: the
   * destination still holds the descriptor it had when asked (a synchronous
   * destination switches at once, an asynchronous one when the open
   * completes). Bounded in time: an open that fails never switches.
   */
  private reopenInFlight(): boolean {
    if (this.reopenFrom === null) return false;
    if (this.dest.fd !== this.reopenFrom || this.now() - this.reopenAt > READY_FALLBACK_MS * 2) {
      this.reopenFrom = null;
      return false;
    }
    return true;
  }

  private rotate(): void {
    const limits = this.limits;
    if (!limits) return;
    if (this.compressing) { this.rotateAfterCompress = true; return; }
    const release = this.lock();
    if (!release) return; // another process is rotating; check() follows it afterwards
    try {
      let st: Stats;
      try { st = statSync(this.path); } catch { this.reopen(); this.bytes = 0; return; }
      // Rotated by someone else between the check and the lock.
      if (!this.holds(st)) { this.reopen(); this.bytes = 0; return; }
      if (st.size < limits.maxBytes) { this.bytes = st.size; return; }
      this.shift(limits.keep);
      renameSync(this.path, `${this.path}.1`);
      // Listen before reopening: a synchronous destination is ready at once.
      this.afterReopen(() => this.compressBacklog());
      this.reopen();
      this.bytes = 0;
      this.failing = false;
    } catch (err) {
      this.fail("rotate", err);
      // Do not try again on every write: the next periodic check will.
      this.bytes = 0;
    } finally {
      release();
    }
  }

  /** Make room for a new `.1`: drop what would pass `keep`, move the rest up one. */
  private shift(keep: number): void {
    const dir = dirname(this.path);
    const rotated = listRotated(this.path);
    for (const r of rotated) if (r.index >= keep) unlinkSync(join(dir, r.name));
    for (const r of rotated.filter((x) => x.index < keep).reverse()) {
      renameSync(join(dir, r.name), `${this.path}.${r.index + 1}${r.gz ? ".gz" : ""}`);
    }
  }

  private afterReopen(fn: () => void): void {
    let done = false;
    this.waitingForReopen++;
    const run = () => { if (done) return; done = true; this.waitingForReopen--; clearTimeout(fallback); fn(); };
    const fallback = setTimeout(run, READY_FALLBACK_MS);
    fallback.unref?.();
    try { this.dest.once("ready", run); } catch { /* fallback runs it */ }
  }

  /** Gzip the plain rotated files that should not stay plain, one at a time. */
  private compressBacklog(): void {
    const limits = this.limits;
    if (!limits || this.compressing) return;
    const dir = dirname(this.path);
    let unsettled = false;
    let rotated: Rotated[];
    try { rotated = listRotated(this.path); } catch { return; } // nothing listed, nothing compressed
    const todo = rotated.filter((r) => {
      if (r.gz) return false;
      let st: Stats;
      try { st = statSync(join(dir, r.name)); } catch { return false; }
      if (r.index < 2 && st.size <= limits.maxBytes * OVERSIZE_FACTOR) return false;
      // Wall clock: file times are. ctime too: a rename does not touch
      // mtime, so a file rotated a moment ago may still look old by mtime.
      if (this.settleMs > 0 && Date.now() - Math.max(st.mtimeMs, st.ctimeMs) < this.settleMs) { unsettled = true; return false; }
      return true;
    });
    // Come back for the files still being written to (see settleMs).
    if (unsettled && !this.settleTimer) {
      this.settleTimer = setTimeout(() => { this.settleTimer = undefined; this.compressBacklog(); }, this.settleMs + 1_000);
      this.settleTimer.unref?.();
    }
    if (todo.length === 0) return;
    const release = this.lock();
    if (!release) return;
    const run = async () => {
      try {
        for (const r of todo) {
          const src = join(dir, r.name);
          const dst = `${src}.gz`;
          const tmp = `${dst}.tmp`;
          try {
            await pipeline(createReadStream(src), createGzip(), createWriteStream(tmp, { mode: 0o600 }));
            renameSync(tmp, dst);
            unlinkSync(src);
          } catch (err) {
            try { unlinkSync(tmp); } catch { /* never created */ }
            // A full disk, most likely: leave the plain file; the next rotation tries again.
            this.fail("compress", err);
            break;
          }
        }
      } finally {
        release();
      }
    };
    this.compressing = run().finally(() => {
      this.compressing = undefined;
      if (this.rotateAfterCompress) {
        this.rotateAfterCompress = false;
        this.check();
      }
    });
  }

  /**
   * Take the rotation lock, or return null when another live process holds
   * it. A lock whose holder is gone (or that is very old) is taken over.
   */
  private lock(): (() => void) | null {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        // Written whole, then linked into place: link() fails if the lock
        // exists, and nobody ever sees a lock file without its pid in it
        // (an empty one would read as stale and be taken over).
        const tmp = `${this.lockPath}.${process.pid}`;
        const fd = openSync(tmp, "w", 0o600);
        try { writeSync(fd, String(process.pid)); } finally { closeSync(fd); }
        try { linkSync(tmp, this.lockPath); } finally { try { unlinkSync(tmp); } catch { /* gone */ } }
        return () => {
          try {
            if (readFileSync(this.lockPath, "utf8").trim() === String(process.pid)) unlinkSync(this.lockPath);
          } catch { /* already gone */ }
        };
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "EEXIST") { this.fail("lock", err); return null; }
        if (attempt > 0 || !this.lockIsStale()) return null;
        try { unlinkSync(this.lockPath); } catch { /* raced */ }
      }
    }
    return null;
  }

  private lockIsStale(): boolean {
    try {
      const st = statSync(this.lockPath);
      if (this.now() - st.mtimeMs > LOCK_STALE_MS) return true;
      const pid = Number(readFileSync(this.lockPath, "utf8").trim());
      if (!Number.isInteger(pid) || pid <= 0) return true;
      if (pid === process.pid) return !this.compressing;
      return !this.isAlive(pid);
    } catch (err) {
      // Gone already: nothing to take over. Unreadable may still be a live holder's.
      return isEnoent(err);
    }
  }

  private fail(step: string, err: unknown): void {
    if (this.failing) return;
    this.failing = true;
    const msg = errorMessage(err);
    this.report(`[tomo] log rotation (${step}) failed for ${this.path}: ${msg}; further failures are not reported until a rotation succeeds`);
  }
}
