import { inspect } from "node:util";

/**
 * Stable, greppable tokens. They are in the log message (not only a structured
 * field) so `grep TOMO_UNCAUGHT_EXCEPTION ~/.tomo/logs/*` works across the pino
 * JSON file, the pretty-printed console, `tomo logs`, and the raw stderr line
 * the exception handler writes. Do not reword them.
 */
export const UNHANDLED_REJECTION_MARKER = "TOMO_UNHANDLED_REJECTION";
export const UNCAUGHT_EXCEPTION_MARKER = "TOMO_UNCAUGHT_EXCEPTION";

/** Rejections logged in full per window before the handler starts summarising. */
export const REJECTION_LOG_BURST = 5;
/** Rate-limit window, and the interval at which a summary line is emitted. */
export const REJECTION_LOG_WINDOW_MS = 60_000;

/** The two pino levels these handlers use. Structural, so `log` satisfies it. */
export interface ErrorLogger {
  error: (obj: Record<string, unknown>, msg: string) => void;
  fatal: (obj: Record<string, unknown>, msg: string) => void;
}

export interface ProcessErrorHandlerOptions {
  /**
   * Defaults to a console logger. This module does not import `logger.ts`:
   * the bootstrap handlers are installed before pino exists, so a throw while
   * pino is set up (an unwritable `TOMO_LOG_FILE` directory fails `logger.ts`
   * at module level) still dies with a marker.
   */
  logger?: ErrorLogger;
  /**
   * Last-ditch salvage before an uncaught exception exits. Must be
   * synchronous, bounded and local (see the exception path below).
   */
  beforeExit?: (err: Error) => void;
  /** Injected for tests. Defaults to `process.exit`. */
  exit?: (code: number) => void;
  /**
   * Injected for tests. Ends the process when `exit` itself throws, as an
   * `exit` listener can (see forceExitProcess); otherwise the daemon would
   * live on after saying it could not start. Defaults to forceExitProcess.
   */
  forceExit?: (code: number) => void;
  /** Injected for tests. Defaults to `process.stderr.write`. */
  writeStderr?: (line: string) => void;
  /** Injected for tests. Defaults to `Date.now`. */
  now?: () => number;
  /**
   * Injected for tests. Defaults to an unref'd `setTimeout`. Flushes the
   * rate-limit summary when a window ends quietly, so a burst that stops still
   * reports what it suppressed.
   */
  schedule?: (fn: () => void, ms: number) => void;
  target?: NodeJS.EventEmitter;
}

const consoleLogger: ErrorLogger = {
  error: (obj, msg) => console.error(msg, obj.err),
  fatal: (obj, msg) => console.error(msg, obj.err),
};

/**
 * Handlers currently installed by this module, so a second install replaces
 * rather than stacks. The daemon installs twice on purpose: once bare at the
 * very top of startup, then again with pino once the logger exists.
 */
let uninstallCurrent: (() => void) | null = null;
/** The exception path of the current install, for {@link raiseFatal}. */
let currentOnException: ((err: unknown, origin?: string) => void) | null = null;

/**
 * Route a failure that was caught, but is fatal, through the same path an
 * uncaught exception takes: stderr marker, fatal log, salvage, exit(1).
 *
 * Exists for the startup promise. `cli.ts` runs commander's synchronous
 * `parse()` and `startForeground()` is async, so a rejection from
 * `agent.start()` (say, iMessage refusing because `imsg` lacks Full Disk
 * Access after Telegram has begun polling) would surface as an unhandled
 * rejection, and "log and continue" would leave a half-started daemon (pid
 * file held, one channel live, no schedulers) running indefinitely. The start
 * command catches it and sends it here. Works before any handler is installed
 * too (bare stderr + exit).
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

/**
 * A console-only variant for the window before the logger module is loaded.
 * An exception during config parsing or a module-level throw in `agent.ts`
 * happens before pino exists, and must still die with a marker.
 */
export function installBootstrapErrorHandlers(): () => void {
  return installProcessErrorHandlers({ logger: consoleLogger });
}

/**
 * End the process even though an `exit` listener threw (pino's final flush
 * throws "sonic boom is not ready yet" when the log file has not opened). The
 * throwing listener stops Node from running the ones after it (the pid-file
 * release among them): run each one now, each on its own, so a second throw
 * cannot stop the rest. They are idempotent cleanups.
 */
export function forceExitProcess(code: number): void {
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
 * Install the daemon's last-resort error handlers. Without them Node
 * terminates on an unhandled rejection, and since `shutdown()` is wired only
 * to SIGINT/SIGTERM no cleanup runs (stale pid file, orphaned `imsg rpc`
 * child, metrics port and watch socket held).
 *
 * **`unhandledRejection`: log, do not exit.** Almost every rejection here is
 * one orphaned promise (a fire-and-forget send, a background runner, a
 * channel retry) and the rest of the daemon is intact; killing it would cost
 * every live session and the in-flight turn. The `log.error` also lands on
 * the watch bus as an `issue` event (the `logMethod` hook in logger.ts), so it
 * increments `tomo_issues_total{level="error"}` and shows in the watch TUI.
 *
 * That fan-out is why the rejection path is rate limited: a rejecting promise
 * in a hot loop would otherwise become a log-and-socket storm. The first
 * {@link REJECTION_LOG_BURST} per {@link REJECTION_LOG_WINDOW_MS} are logged in
 * full; then one summary line per window reports how many were suppressed.
 *
 * **`uncaughtException`: log, then exit non-zero.** The throw unwound an
 * arbitrary stack, so a registry write may be half-applied or a lock held by
 * nobody; continuing risks corrupting durable state. Exiting non-zero is also
 * how launchd `KeepAlive` sees a failure and restarts a clean process. A
 * deterministic uncaught exception therefore becomes a restart loop, bounded
 * by `ThrottleInterval` in the LaunchAgent plist (30s, cli/service.ts) rather
 * than launchd's 10s default; a wedged daemon nobody notices would be worse.
 *
 * Returns an uninstall function (used by tests; the daemon never uninstalls).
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

  // Close the current window: report what it suppressed (if anything) and
  // start a fresh one. Called on the first rejection after a window has
  // elapsed, and from a timer at the window's end so a burst that stops still
  // gets its count reported.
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

    // One salvage step: record the inbound messages this daemon accepted and
    // will now never answer (a synchronous append to the local transcript), so
    // a crash does not turn a received message into a silent non-answer. Not a
    // shutdown: nothing here awaits, touches the network or trusts a channel,
    // because the state that produced the throw is untrustworthy.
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

/**
 * Render any rejection reason usefully, objects included. Must not throw: a
 * value with a hostile `util.inspect.custom` (or `toString`) would make the
 * exception handler itself throw, which skips the `exit` event (Node 22 and
 * 24) and with it the pid-file release and the inbound salvage.
 */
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
