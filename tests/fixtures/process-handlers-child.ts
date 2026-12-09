/**
 * Child-process half of the process-handler tests. Run via tsx:
 *
 *   tsx tests/fixtures/process-handlers-child.ts <mode>
 *
 * Modes:
 *   rejection             handlers installed, then a synthetic unhandled rejection
 *   exception             handlers installed, then a synthetic uncaught throw
 *   startup-fatal         handlers installed, then an async "start command" that
 *                         catches its failure and calls raiseFatal
 *   startup-fatal-exit-throws  as startup-fatal, but an earlier `exit` listener
 *                         throws (pino's flush before its log file opened);
 *                         a later listener prints CLEANUP (the pid-file release)
 *
 * Every mode prints `ALIVE` and exits 0 after 400ms IF it survives. Whether
 * that line appears is the entire test: it cannot be observed in-process,
 * because Node's default unhandled-rejection behaviour is to terminate.
 */
import { writeSync } from "node:fs";
import { installProcessErrorHandlers, raiseFatal } from "../../src/process-handlers.js";

const mode = process.argv[2];

installProcessErrorHandlers({
  // A synchronous stdout logger: pino's real transport is a worker thread
  // whose output can be lost when the process exits, and this test is about
  // process semantics, not pino.
  logger: {
    error: (obj, msg) => process.stdout.write(
      `ERROR ${msg} marker=${String(obj.marker)} detail=${(obj.err as Error | undefined)?.message ?? ""}\n`,
    ),
    fatal: (obj, msg) => process.stdout.write(`FATAL ${msg} marker=${String(obj.marker)}\n`),
  },
});

if (mode === "startup-fatal-exit-throws") {
  process.on("exit", () => { throw new Error("sonic boom is not ready yet"); });
  process.on("exit", () => { writeSync(1, "CLEANUP\n"); });
  void (async () => {
    try { await new Promise((r) => setTimeout(r, 10)); throw new Error("No channel could start"); }
    catch (err) { raiseFatal(err, "startup"); }
  })();
} else if (mode === "startup-fatal") {
  // The shape of `cli.ts` + `startCommand`: an async action whose promise the
  // synchronous `program.parse()` never observes. Uncaught, its rejection is
  // an unhandled rejection, which the handlers above would survive; so the
  // command catches it and calls raiseFatal.
  const startForeground = async () => {
    await new Promise((r) => setTimeout(r, 10));
    throw new Error("iMessage: imsg lacks Full Disk Access");
  };
  void (async () => { try { await startForeground(); } catch (err) { raiseFatal(err, "startup"); } })();
} else if (mode === "exception") {
  // Outside any try/catch and off the main tick — the shape a real daemon
  // crash takes (a throw inside a setInterval callback, e.g. PetScheduler).
  setTimeout(() => { throw new Error("synthetic uncaught exception"); }, 20);
} else {
  // A floating rejected promise: nobody awaits it, nobody attaches a catch.
  void Promise.reject(new Error("synthetic unhandled rejection"));
}

setTimeout(() => {
  process.stdout.write("ALIVE\n");
  process.exit(0);
}, 400);
