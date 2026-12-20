import { log } from "../logger.js";

// The bounds of the daemon's shutdown steps. Their sum, with the memory
// check's settle and the manager's two waits, stays inside
// SHUTDOWN_DEADLINE_MS (cli/service.ts) with room to spare, so the steps that
// keep durable state (the manager's flush, the ledger, the inbox record) are
// never cut by the deadline: tests/shutdown-bounds.test.ts adds them up.

/** An aborted forced compaction stops before its next rewrite; this covers one step already in flight. */
export const FORCE_COMPACT_SHUTDOWN_TIMEOUT_MS = 3_000;
/** ACP agents and their task bridges: a kill escalates to SIGKILL after a 3 s grace. */
export const ACP_SHUTDOWN_TIMEOUT_MS = 4_000;
/** An in-flight OAuth refresh sweep: a token exchange is one HTTP round-trip. */
export const MCP_SWEEP_SHUTDOWN_TIMEOUT_MS = 3_000;
/**
 * Channel `quiesce`: attachment IO and a download already inside the parse
 * path. A row cut here may already be acknowledged, so it keeps the most room.
 */
export const CHANNEL_QUIESCE_TIMEOUT_MS = 10_000;
/**
 * An aborted /rewind winding down. Abort is honoured between steps, so this
 * only covers one step already in flight (a fork or transcript read); a stall
 * past it is abandoned, never published.
 */
export const REWIND_SHUTDOWN_TIMEOUT_MS = 3_000;
/** Queued usage-ledger rows (local appends). */
export const USAGE_LEDGER_SHUTDOWN_TIMEOUT_MS = 2_000;
/** The OpenCode host closing (its sessions are closed before). */
export const OPENCODE_SHUTDOWN_TIMEOUT_MS = 3_000;
/**
 * Channel `teardown`, last and fallible. Telegram's final `getUpdates` began
 * at `closeIngestion`, so by now it has mostly run; grammY's own client
 * timeout is 500 s, which nothing durable may wait behind.
 */
export const CHANNEL_TEARDOWN_TIMEOUT_MS = 5_000;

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
