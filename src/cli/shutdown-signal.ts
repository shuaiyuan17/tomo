/** One per process however many signals (`tomo restart` sends two), bounded by `deadlineMs`; `exit` exactly once. */
export function shutdownOnSignal(deps: {
  log: { warn: (obj: object, msg: string) => void; error: (obj: object, msg: string) => void };
  /** Synchronous, before any await: from here on a CLI that dies is not retried (Agent.beginShutdown). */
  beginShutdown: () => void;
  stopParts: () => Promise<void>;
  stopAgent: () => Promise<void>;
  deadlineMs: number;
  exit: (outcome: "stopped" | "overran") => void;
}): () => void {
  const { log } = deps;
  let stopping = false;
  let exited = false;
  let deadline: NodeJS.Timeout | undefined;
  const exitOnce = (outcome: "stopped" | "overran"): void => {
    if (exited) return;
    exited = true;
    clearTimeout(deadline);
    deps.exit(outcome);
  };
  const shutdown = async (): Promise<void> => {
    try {
      await deps.stopParts();
    } catch (err) {
      log.error({ err }, "A part of Tomo failed to stop; stopping the agent anyway");
    }
    // `agent.stop()` bounds and swallows its own steps; a throw escaping it
    // is logged, and the exit still happens.
    try {
      await deps.stopAgent();
    } catch (err) {
      log.error({ err }, "Agent shutdown failed; exiting anyway");
    }
    exitOnce("stopped");
  };
  return () => {
    if (stopping) {
      log.warn({}, "Already shutting down; signal ignored");
      return;
    }
    stopping = true;
    // A terminal's signal kills the CLI children too, and stopParts may take
    // seconds: their deaths must not be retried meanwhile.
    try {
      deps.beginShutdown();
    } catch (err) {
      log.error({ err }, "Could not mark the shutdown as begun; stopping anyway");
    }
    deadline = setTimeout(() => {
      log.error({ deadlineMs: deps.deadlineMs }, "Shutdown did not finish in time; exiting without it");
      exitOnce("overran");
    }, deps.deadlineMs);
    deadline.unref();
    shutdown().catch((err: unknown) => {
      log.error({ err }, "Shutdown failed; exiting anyway");
      exitOnce("stopped");
    });
  };
}
