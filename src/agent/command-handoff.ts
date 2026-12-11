import { log } from "../logger.js";

/**
 * How long a channel waits on a chat command before taking its next message.
 * Most commands answer in well under a second. One that is still running past
 * this (`/login` waiting on the Claude CLI, a verification probe) goes on in the
 * background and the channel moves on.
 */
export const COMMAND_HANDOFF_WAIT_MS = 15_000;

/**
 * Bound how long a chat command holds its channel's inbound queue.
 *
 * A channel awaits its command handler before the next message: the iMessage
 * watch FIFO does, row by row. A command that never settles therefore stalls
 * every message after it, silently (2026-12-10: a `/login` waiting for a sign-in
 * link that never came held the owner's next iMessage for minutes, with the
 * channel still reported as started).
 *
 * Settles with the command when it finishes in time, rejecting as it does (a
 * channel that replays a failed row still sees the failure). Past `waitMs` it
 * resolves, the command keeps running, and a later failure is only logged:
 * the command owns its own reply, and replaying it would run it twice.
 */
export function boundCommandHandoff(
  run: Promise<void>,
  info: { command: string; channel: string },
  waitMs: number = COMMAND_HANDOFF_WAIT_MS,
): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<"late">((resolve) => {
    timer = setTimeout(() => resolve("late"), waitMs);
    timer.unref?.();
  });
  return Promise.race([run.then(() => "done" as const), late])
    .then((outcome) => {
      if (outcome !== "late") return;
      log.warn({ ...info, waitMs }, "Chat command still running; the channel takes its next messages meanwhile");
      run.catch((err: unknown) => {
        log.warn({ err, ...info }, "Chat command failed after its channel moved on");
      });
    })
    .finally(() => clearTimeout(timer));
}
