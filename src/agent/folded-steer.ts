import { readFileSync } from "node:fs";
import { log } from "../logger.js";
import type { TurnAttempt, TurnAttemptEnd } from "./turn-request.js";

/** A TurnAttempt its dispatch settles: the first answer stands. Any end but `retried` also ends `retryFailed`. */
export interface SettledTurnAttempt extends TurnAttempt {
  settle(end: TurnAttemptEnd): void;
  /** The retry ended: with `err` if it died too. */
  endRetry(err?: Error): void;
  /** The dispatch is over: not retried, or its retry ended (whichever was not said yet). */
  close(): void;
}

/** `ownerShowsFailure`: the owner's turn reports its own error to the chat. */
export function createTurnAttempt(ownerShowsFailure = false): SettledTurnAttempt {
  let shown = ownerShowsFailure;
  let answer!: (ended: TurnAttemptEnd) => void;
  let end!: (err: Error | undefined) => void;
  const ended = new Promise<TurnAttemptEnd>((resolve) => { answer = resolve; });
  const retryFailed = new Promise<Error | undefined>((resolve) => { end = resolve; });
  return {
    ended,
    retryFailed,
    settle: (value) => { answer(value); if (value !== "retried") end(undefined); },
    endRetry: (err) => { end(err); },
    close: () => { answer("other"); end(undefined); },
    claimFailureShown: () => { const first = shown; shown = true; return first; },
  };
}

/**
 * Whether the CLI's transcript at `path` holds the message `uuid`: as a user
 * line of its own (a message that began a turn), or as the `queued_command`
 * attachment the CLI writes for a message folded in mid-turn (`source_uuid`).
 * Observed with the CLI of SDK 0.3.357, one run each: a SIGKILL right after the fold's
 * echo left neither line, and the resumed model did not know the message; a
 * kill at the next model frame left the attachment, and it did. A file that is
 * missing or unreadable holds nothing: the message then runs on its own, which
 * at worst shows it to the model twice.
 */
export function transcriptHoldsMessage(path: string, uuid: string | undefined): boolean {
  if (!uuid) return false;
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") log.warn({ err, path }, "Could not read the CLI's transcript to find a folded message");
    return false;
  }
  // The file carries large request blobs: only a line naming the uuid is parsed.
  if (!text.includes(uuid)) return false;
  return text.split("\n").some((line) => {
    if (!line.includes(uuid)) return false;
    let e: { type?: unknown; uuid?: unknown; attachment?: { type?: unknown; source_uuid?: unknown } };
    try { e = JSON.parse(line) as typeof e; } catch { return false; }
    if (e.type === "user") return e.uuid === uuid;
    return e.type === "attachment" && e.attachment?.type === "queued_command" && e.attachment.source_uuid === uuid;
  });
}
