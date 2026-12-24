import { readJsonlFileSync } from "../jsonl.js";
import { log } from "../logger.js";
import type { TurnAttempt } from "./turn-request.js";

/** A TurnAttempt its dispatch settles: the first answer stands. */
export interface SettledTurnAttempt extends TurnAttempt {
  settle(retried: boolean): void;
}

export function createTurnAttempt(): SettledTurnAttempt {
  let answer!: (retried: boolean) => void;
  const retried = new Promise<boolean>((resolve) => { answer = resolve; });
  return { retried, settle: (value) => { answer(value); } };
}

/**
 * Whether the CLI's transcript at `path` holds the message `uuid`: as a user
 * line of its own (a message that began a turn), or as the `queued_command`
 * attachment the CLI writes for a message folded in mid-turn (`source_uuid`).
 * Observed with the CLI SDK 0.3.357 runs: a SIGKILL right after the fold's
 * echo left neither line, and the resumed model did not know the message; a
 * kill at the next model frame left the attachment, and it did. A file that is
 * missing or unreadable holds nothing: the message then runs on its own, which
 * at worst shows it to the model twice.
 */
export function transcriptHoldsMessage(path: string, uuid: string | undefined): boolean {
  if (!uuid) return false;
  let events: unknown[];
  try {
    events = readJsonlFileSync(path);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") log.warn({ err, path }, "Could not read the CLI's transcript to find a folded message");
    return false;
  }
  return events.some((entry) => {
    const e = entry as { type?: unknown; uuid?: unknown; attachment?: { type?: unknown; source_uuid?: unknown } };
    if (e.type === "user") return e.uuid === uuid;
    return e.type === "attachment" && e.attachment?.type === "queued_command" && e.attachment.source_uuid === uuid;
  });
}
