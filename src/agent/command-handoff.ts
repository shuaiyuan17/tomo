import { log } from "../logger.js";

/**
 * How long a channel waits on a detachable command (see
 * {@link isDetachableCommand}) before taking its next message. One still
 * running past this goes on in the background and the channel moves on.
 */
export const COMMAND_HANDOFF_WAIT_MS = 15_000;

/**
 * Commands whose queue hold is bounded: those waiting on something outside
 * Tomo. Others keep order and replay (a `/new` must not overtake a `/rewind`);
 * a lost `/login` is simply resent.
 */
const DETACHABLE_COMMANDS = new Set(["login"]);

export function isDetachableCommand(command: string): boolean {
  return DETACHABLE_COMMANDS.has(command);
}

/**
 * Bound how long a command holds its channel's inbound queue (channels await
 * the handler, so one that never settles would stall every later message).
 * In time: settles as the command does. Past `waitMs`: resolves, the command
 * runs on, and a later failure is only logged (replaying would run it twice).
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
