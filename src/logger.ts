import pino from "pino";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { watchBus } from "./watch/bus.js";
import { RotatingLogFile, type LogRotationLimits } from "./log-rotation.js";
import { LOG_REDACT_PATHS, redactLogRecord, redactSerializedError, scrubSecretValues } from "./redact.js";

// Blank is unset here too: `TOMO_LOG_FILE="  "` is truthy as a string and
// would open a whitespace-named file in the working directory.
const logFile = process.env.TOMO_LOG_FILE?.trim() || undefined;

/**
 * No transport worker (set by `vitest.config.ts`): each transport adds an exit
 * listener, and vitest evaluates this module once per file in one process.
 * Everything that shapes a record is unchanged, so tests exercise the same
 * logger; only where bytes land differs. A Tomo variable, not `VITEST`, so the
 * runner cannot decide how the daemon logs.
 */
const logInline = process.env.TOMO_LOG_INLINE !== undefined;

// When running as daemon, log to file (see `fileStream` below); otherwise
// pretty-print to stdout.
const transport = logInline || logFile
  ? undefined
  : {
      target: "pino-pretty",
      options: {
        colorize: true,
        ignore: "pid,hostname",
        translateTime: "HH:MM:ss",
      },
    };

/**
 * A sonic-boom destination in this thread, wrapped in rotation: a transport's
 * worker could never be told to reopen and would append to the renamed file.
 * Writes stay off the event loop; `maxLength` drops lines past what a stalled
 * disk may buffer. Rotation waits for `configureLogRotation`.
 */
const fileStream: RotatingLogFile | undefined = !logInline && logFile
  ? (() => {
      mkdirSync(dirname(logFile), { recursive: true });
      const dest = pino.destination({ dest: logFile, sync: false, mkdir: true, maxLength: 64 * 1024 * 1024 });
      // A write error (ENOSPC on a full disk) must not become an uncaught
      // exception: pino's own listener re-emits anything but EPIPE, which
      // throws when nobody else listens. Say it once on stderr and go on.
      let reported = false;
      dest.on("error", (err: Error) => {
        if (reported) return;
        reported = true;
        try { process.stderr.write(`[tomo] writing ${logFile} failed: ${err.message}; further write errors are not reported\n`); } catch { /* nowhere left */ }
      });
      return new RotatingLogFile(logFile, dest);
    })()
  : undefined;

/** In-process stand-in, used only when `logInline`. */
const destination: pino.DestinationStream | undefined = fileStream ?? (!logInline
  ? undefined
  : logFile
    ? (() => {
        mkdirSync(dirname(logFile), { recursive: true });
        return pino.destination({ dest: logFile, sync: true });
      })()
    : { write: () => { /* discard */ } });

/** A no-op when this process does not log to a file. */
export function configureLogRotation(limits: LogRotationLimits): void {
  fileStream?.configure(limits);
}

/** Flatten a pino call's args into one short line for the watch feed. */
function issueMessage(args: unknown[]): string {
  const parts: string[] = [];
  for (const arg of args) {
    if (typeof arg === "string") {
      parts.push(arg);
    } else if (arg instanceof Error) {
      parts.push(arg.message);
    } else if (arg && typeof arg === "object" && "err" in arg) {
      const err = (arg as { err: unknown }).err;
      if (err instanceof Error) parts.push(err.message);
      else if (typeof err === "string") parts.push(err);
    }
  }
  // An Error's message has not been scrubbed (grammY echoes the token URL),
  // and this goes to watch clients and activity.ndjson. Scrub, then clip.
  const msg = scrubSecretValues(parts.join(" — ").trim());
  return (msg || "(no message)").slice(0, 300);
}

const DEFAULT_LOG_LEVEL = "debug";
// pino throws at import on a level it does not know, which would kill every
// command before it could say why. A blank LOG_LEVEL is unset (config.ts
// envVar has the same rule; this module cannot import it).
const requestedLevel = process.env.LOG_LEVEL?.trim() || DEFAULT_LOG_LEVEL;
const levelKnown = requestedLevel === "silent" || Object.hasOwn(pino.levels.values, requestedLevel);

export const log = pino({
  level: levelKnown ? requestedLevel : DEFAULT_LOG_LEVEL,
  // Mutually exclusive with the `destination` stream below: pino refuses
  // both at once.
  ...(transport ? { transport } : {}),
  // A cheap first layer; the censor is pino's default `[Redacted]`.
  redact: { paths: LOG_REDACT_PATHS },
  formatters: {
  // The same names at any depth; returns the record unchanged (no clone) when clean.
    log: (record) => redactLogRecord(record),
  },
  serializers: {
  // Serialize first so the stack survives; `formatters.log` runs before
  // serializers and only sees a raw Error.
    err: (err: unknown) => redactSerializedError(pino.stdSerializers.err(err as Error)),
  },
  hooks: {
    // Tap warn/error so the watch TUI's "last issue" pane works without
    // parsing the log file. The watch bus never logs, so this cannot recurse.
    logMethod(args, method, level) {
      // The message: no key to match, so by the value's shape.
      for (let i = 0; i < args.length; i++) {
        if (typeof args[i] === "string") args[i] = scrubSecretValues(args[i] as string);
      }
      if (level >= 40) {
        watchBus.publish({ type: "issue", level: level >= 50 ? "error" : "warn", msg: issueMessage(args) });
      }
      return method.apply(this, args);
    },
  },
}, destination);

if (!levelKnown) {
  log.warn(`LOG_LEVEL ${JSON.stringify(requestedLevel)} is not a log level (${[...Object.keys(pino.levels.values), "silent"].join(", ")}); using ${DEFAULT_LOG_LEVEL}`);
}
