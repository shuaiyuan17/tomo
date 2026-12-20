import { log } from "../logger.js";

/**
 * Run one shutdown step under a deadline, swallowing failures.
 *
 * Neither a rejection nor a stall may propagate: every caller is on the path
 * to `process.exit()`, and a step that hangs is a daemon that will not die.
 * The timer is cleared on the fast path so it cannot hold the loop open; work
 * past the deadline is left running, as there is no cancellation to hand a
 * channel.
 */
export async function boundedShutdownStep(label: string, timeoutMs: number, run: () => Promise<unknown>): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expiry = new Promise<"timeout">((resolve) => {
    timer = setTimeout(() => resolve("timeout"), timeoutMs);
  });
  try {
    const outcome = await Promise.race([
      run().then(() => "done" as const, (err) => { log.error({ err, step: label }, "Shutdown step failed"); return "done" as const; }),
      expiry,
    ]);
    if (outcome === "timeout") {
      log.warn({ step: label, timeoutMs }, "Shutdown step timed out; continuing");
    }
  } finally {
    if (timer) clearTimeout(timer);
  }
}
