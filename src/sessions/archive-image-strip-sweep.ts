// The daemon's daily run of `runArchiveImageStrip` (see archive-image-strip.ts).
import { log } from "../logger.js";
import {
  formatStripReport,
  runArchiveImageStrip,
  type RegistryReader,
  type StripArchivesReport,
} from "./archive-image-strip.js";

/** First run this long after start, so it never competes with boot. */
export const ARCHIVE_IMAGE_STRIP_FIRST_DELAY_MS = 10 * 60 * 1000;
export const ARCHIVE_IMAGE_STRIP_INTERVAL_MS = 24 * 60 * 60 * 1000;
/** A deferred run is tried again this much later (not a whole day later). */
export const ARCHIVE_IMAGE_STRIP_DEFER_RETRY_MS = 60 * 60 * 1000;

export interface ArchiveImageStripSweepOptions {
  registry: RegistryReader;
  sessionsDir: string;
  statePath: string;
  /** The daemon's live sessions: true while one holds this SDK id. */
  isLive?: (sdkSessionId: string) => boolean;
  /** 0 = off: nothing is scheduled. */
  olderThanDays: number;
  firstDelayMs?: number;
  intervalMs?: number;
  /**
   * Why a run should wait, or null to go ahead. Checked at each run; a
   * deferred run is retried after `deferRetryMs`. The daemon defers on a
   * critically full disk (src/disk-guard.ts): a strip writes a temporary copy
   * of each archive it rewrites.
   */
  deferReason?: () => string | null;
  deferRetryMs?: number;
  /** Test seam: called with each run's report (or error). */
  onRun?: (result: StripArchivesReport | Error) => void;
}

export interface ArchiveImageStripSweep {
  /** Cancel the timers and abort a run in progress (its tmp file is removed). */
  stop(): void;
  /** The run in progress, if any. */
  readonly inFlight: Promise<void> | undefined;
}

export function startArchiveImageStripSweep(opts: ArchiveImageStripSweepOptions): ArchiveImageStripSweep | undefined {
  if (!(opts.olderThanDays > 0)) return undefined;
  const abort = new AbortController();
  let inFlight: Promise<void> | undefined;
  let interval: ReturnType<typeof setInterval> | undefined;
  let retry: ReturnType<typeof setTimeout> | undefined;

  const run = () => {
    if (inFlight || abort.signal.aborted) return;
    const deferred = opts.deferReason?.() ?? null;
    if (deferred) {
      log.info({ reason: deferred }, "Archive image strip deferred");
      if (!retry) {
        retry = setTimeout(() => { retry = undefined; run(); }, opts.deferRetryMs ?? ARCHIVE_IMAGE_STRIP_DEFER_RETRY_MS);
        retry.unref();
      }
      return;
    }
    const started = Date.now();
    inFlight = runArchiveImageStrip(opts.registry, {
      sessionsDir: opts.sessionsDir,
      olderThanDays: opts.olderThanDays,
      statePath: opts.statePath,
      signal: abort.signal,
      ...(opts.isLive ? { isLive: opts.isLive } : {}),
    }).then((report) => {
      const fields = {
        files: report.files, candidates: report.candidates, images: report.images,
        bytesBefore: report.bytesBefore, bytesAfter: report.bytesAfter, savedBytes: report.savedBytes,
        ms: Date.now() - started,
      };
      if (report.errors.length > 0) log.warn({ ...fields, errors: report.errors }, `Archive image strip: ${formatStripReport(report)}`);
      else if (report.files > 0) log.info(fields, `Archive image strip: ${formatStripReport(report)}`);
      else log.debug(fields, "Archive image strip: nothing to strip");
      opts.onRun?.(report);
    }, (err: unknown) => {
      log.warn({ err }, "Archive image strip failed");
      opts.onRun?.(err instanceof Error ? err : new Error(String(err)));
    }).finally(() => { inFlight = undefined; });
  };

  const first = setTimeout(() => {
    run();
    interval = setInterval(run, opts.intervalMs ?? ARCHIVE_IMAGE_STRIP_INTERVAL_MS);
    interval.unref();
  }, opts.firstDelayMs ?? ARCHIVE_IMAGE_STRIP_FIRST_DELAY_MS);
  first.unref();

  return {
    stop() {
      clearTimeout(first);
      if (interval) clearInterval(interval);
      if (retry) clearTimeout(retry);
      abort.abort();
    },
    get inFlight() { return inFlight; },
  };
}
