import { inspect } from "node:util";

/** In the message itself, so one grep finds them in every log form. Do not reword them. */
export const UNHANDLED_REJECTION_MARKER = "TOMO_UNHANDLED_REJECTION";
export const UNCAUGHT_EXCEPTION_MARKER = "TOMO_UNCAUGHT_EXCEPTION";

/** Rejections logged in full per window before the handler starts summarising. */
export const REJECTION_LOG_BURST = 5;
/** Rate-limit window, and the interval at which a summary line is emitted. */
export const REJECTION_LOG_WINDOW_MS = 60_000;

/** The two pino levels these handlers use. Structural, so `log` satisfies it. */
interface ErrorLogger {
  error: (obj: Record<string, unknown>, msg: string) => void;
  fatal: (obj: Record<string, unknown>, msg: string) => void;
}

export interface ProcessErrorHandlerOptions {
  /** Not pino: the bootstrap handlers run before it exists, so a throw while pino is set up still dies with a marker. */
  logger?: ErrorLogger;
  /** Last-ditch salvage before an uncaught exception exits: synchronous, bounded and local. */
  beforeExit?: (err: Error) => void;
  /** Injected for tests. Defaults to `process.exit`. */
  exit?: (code: number) => void;
  /** Ends the process when `exit` itself throws (an exit listener can), or the daemon would live on. */
  forceExit?: (code: number) => void;
  /** Injected for tests. Defaults to `process.stderr.write`. */
  writeStderr?: (line: string) => void;
  /** Injected for tests. Defaults to `Date.now`. */
  now?: () => number;
  /** Defaults to an unref'd timer, so a burst that stops still reports what it suppressed. */
  schedule?: (fn: () => void, ms: number) => void;
  target?: NodeJS.EventEmitter;
}

const consoleLogger: ErrorLogger = {
  error: (obj, msg) => console.error(msg, obj.err),
  fatal: (obj, msg) => console.error(msg, obj.err),
};

/** A second install replaces the first: the daemon installs bare at startup, then again with pino. */
let uninstallCurrent: (() => void) | null = null;
/** The exception path of the current install, for {@link raiseFatal}. */
let currentOnException: ((err: unknown, origin?: string) => void) | null = null;

/**
 * A caught but fatal failure through the uncaught-exception path (marker,
 * fatal log, salvage, exit 1). For the startup promise: logged and continued,
 * a failed `agent.start()` would leave a half-started daemon holding the pid
 * file. Works with no handler installed too.
 */
export function raiseFatal(err: unknown, origin: string): void {
  if (currentOnException) {
    currentOnException(err, origin);
    return;
  }
  const error = err instanceof Error ? err : new Error(describeReason(err));
  try {
    process.stderr.write(`${UNCAUGHT_EXCEPTION_MARKER} origin=${origin} ${error.stack ?? error.message}\n`);
  } catch { /* stderr closed */ }
  process.exit(1);
}

/** For throws before pino exists (config parsing, module level). */
export function installBootstrapErrorHandlers(): () => void {
  return installProcessErrorHandlers({ logger: consoleLogger });
}

/**
 * An exit listener that throws (pino's flush before its file opened) stops the
 * rest, the pid-file release among them: each is run here on its own. They
 * are idempotent.
 */
function forceExitProcess(code: number): void {
  for (const listener of process.listeners("exit")) {
    try { (listener as (code: number) => void).call(process, code); } catch { /* keep going */ }
  }
  const really = (process as unknown as { reallyExit?: (code: number) => void }).reallyExit;
  if (typeof really === "function") really.call(process, code);
  process.kill(process.pid, "SIGKILL");
}

/** `process.exit(code)` that still ends the process when an exit listener throws. */
export function exitProcess(code: number): never {
  try {
    process.exit(code);
  } catch {
    forceExitProcess(code);
  }
  throw new Error("unreachable: the process should have exited");
}

/**
 * The daemon's last-resort handlers; without them nothing cleans up (pid file,
 * `imsg rpc` child, ports).
 *
 * `unhandledRejection`: log, do not exit. It is almost always one orphaned
 * promise, and exiting would cost every live session. Rate limited (each one
 * also reaches the watch bus and metrics): {@link REJECTION_LOG_BURST} per
 * window in full, then one summary line.
 *
 * `uncaughtException`: log, then exit non-zero. The unwound stack may have
 * left a write half-applied; launchd restarts a clean process, throttled to
 * 30 s (cli/service.ts).
 */
export function installProcessErrorHandlers(options: ProcessErrorHandlerOptions = {}): () => void {
  // Idempotent by replacement: two stacked handlers would double-log and call
  // `exit` twice.
  uninstallCurrent?.();

  const logger = options.logger ?? consoleLogger;
  const exit = options.exit ?? ((code: number) => process.exit(code));
  const forceExit = options.forceExit ?? forceExitProcess;
  const writeStderr = options.writeStderr ?? ((line: string) => { process.stderr.write(line); });
  const now = options.now ?? Date.now;
  const schedule = options.schedule ?? ((fn, ms) => { setTimeout(fn, ms).unref(); });
  const target = options.target ?? process;

  let windowStart = now();
  let windowCount = 0;
  let installed = true;

  // On the first rejection after a window, and from a timer at its end.
  const closeWindow = () => {
    const suppressed = windowCount - REJECTION_LOG_BURST;
    if (suppressed > 0) {
      logger.error(
        { marker: UNHANDLED_REJECTION_MARKER, suppressed, windowMs: REJECTION_LOG_WINDOW_MS },
        `${UNHANDLED_REJECTION_MARKER}: ${suppressed} further unhandled rejections suppressed in the last ${REJECTION_LOG_WINDOW_MS / 1000}s`,
      );
    }
    windowStart = now();
    windowCount = 0;
  };

  // Arm a flush for the window opened at `openedAt`. A timer that fires early
  // (a coarse clock) re-arms for the remainder rather than giving up; one that
  // finds a different window, or an uninstalled handler, does nothing.
  const armFlush = (openedAt: number) => {
    schedule(() => {
      if (!installed || windowStart !== openedAt) return;
      const remaining = openedAt + REJECTION_LOG_WINDOW_MS - now();
      if (remaining > 0) armFlush(openedAt);
      else closeWindow();
    }, Math.max(0, openedAt + REJECTION_LOG_WINDOW_MS - now()));
  };

  const onRejection = (reason: unknown) => {
    if (now() - windowStart >= REJECTION_LOG_WINDOW_MS) closeWindow();

    windowCount++;
    if (windowCount > REJECTION_LOG_BURST) {
      // First suppressed rejection of this window: close the window and log
      // its count even if no further rejection arrives.
      if (windowCount === REJECTION_LOG_BURST + 1) armFlush(windowStart);
      return;
    }

    // A rejection reason is not necessarily an Error. `String(reason)` would
    // render an object as "[object Object]"; `inspect` keeps the shape, and the
    // raw value stays in the structured field.
    const err = reason instanceof Error ? reason : new Error(describeReason(reason));
    logger.error(
      { err, reason, marker: UNHANDLED_REJECTION_MARKER },
      `${UNHANDLED_REJECTION_MARKER}: unhandled promise rejection; daemon continuing`,
    );
  };

  // Latch: a throw inside the handler, or a second exception on the way out,
  // must not re-enter and loop.
  let exiting = false;
  const onException = (err: unknown, origin?: string) => {
    if (exiting) return;
    exiting = true;
    const error = err instanceof Error ? err : new Error(describeReason(err));
    // Synchronous and unbuffered, first. The daemon log is asynchronous and
    // its final flush can fail (see `forceExitProcess`); stderr is
    // `~/.tomo/logs/launchd.err.log` under launchd.
    try {
      writeStderr(`${UNCAUGHT_EXCEPTION_MARKER} origin=${origin ?? "uncaughtException"} ${error.stack ?? error.message}\n`);
    } catch { /* stderr closed; nothing better to do */ }
    try {
      logger.fatal(
        { err: error, origin, marker: UNCAUGHT_EXCEPTION_MARKER },
        `${UNCAUGHT_EXCEPTION_MARKER}: uncaught exception; exiting non-zero so the supervisor restarts a clean process`,
      );
    } catch { /* logging must never be the reason we fail to exit */ }

    // Records the inbound messages this daemon will now never answer. Nothing
    // here awaits, touches the network or trusts a channel: the state that threw
    // is untrustworthy.
    if (options.beforeExit) {
      const startedAt = now();
      try {
        options.beforeExit(error);
      } catch (salvageErr) {
        try {
          writeStderr(`${UNCAUGHT_EXCEPTION_MARKER} salvage failed: ${describeReason(salvageErr)}\n`);
        } catch { /* stderr closed */ }
      }
      // Synchronous work cannot be preempted, so this is a report, not a cap:
      // if it trips, the salvage hook has grown something that belongs in the
      // ordinary shutdown path.
      const elapsed = now() - startedAt;
      if (elapsed > 1_000) {
        try {
          writeStderr(`${UNCAUGHT_EXCEPTION_MARKER} salvage took ${elapsed}ms (expected <1000ms)\n`);
        } catch { /* stderr closed */ }
      }
    }

    try {
      exit(1);
    } catch (exitErr) {
      try { writeStderr(`${UNCAUGHT_EXCEPTION_MARKER} exit was interrupted (${describeReason(exitErr)}); forcing it\n`); } catch { /* stderr closed */ }
      forceExit(1);
    }
  };

  target.on("unhandledRejection", onRejection);
  target.on("uncaughtException", onException);

  const uninstall = () => {
    // Do not abandon a count: the daemon replaces the bootstrap install with
    // the pino one early in startup, and bootstrap rejections would lose their
    // summary.
    if (installed && windowCount > REJECTION_LOG_BURST) closeWindow();
    installed = false;
    target.off("unhandledRejection", onRejection);
    target.off("uncaughtException", onException);
    if (uninstallCurrent === uninstall) {
      uninstallCurrent = null;
      currentOnException = null;
    }
  };
  uninstallCurrent = uninstall;
  currentOnException = onException;
  return uninstall;
}

/** Must not throw: a throw in the exception handler skips the `exit` event, the pid-file release and the salvage. */
function describeReason(reason: unknown): string {
  if (typeof reason === "string") return reason;
  try {
    return inspect(reason, { depth: 3, breakLength: Infinity });
  } catch {
    // Nothing from the value itself: a hostile `constructor.name` getter or
    // `toString` would be the next trap. `typeof` cannot throw.
    return `<unrenderable ${typeof reason}: inspect() threw>`;
  }
}
