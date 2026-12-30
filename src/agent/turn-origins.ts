import { isSpaceSessionKey } from "../sessions/keys.js";
import { TOMO_EVENT_OPEN_TAG } from "../tomo-event.js";

/**
 * Which of a project's turns read a message from the owner's main
 * conversation. A task the project starts on such a turn is one the main
 * conversation asked for, and tells it when it ends
 * (`SubsessionRecord.origin`). Judged from the notes the harness handed the
 * turn, never from anything the model passes; the next turn's notes replace
 * it, so a task started turns later has no origin.
 */
export class TurnOrigins {
  private readonly origins = new Map<string, string>();

  constructor(private readonly ownerKey: () => string | undefined) {}

  /** The notes handed to the turn starting on `sessionKey`; returns them unchanged. */
  read(sessionKey: string, notes: string): string {
    if (!isSpaceSessionKey(sessionKey)) return notes;
    const owner = this.ownerKey();
    if (owner !== undefined && notes.includes(`${TOMO_EVENT_OPEN_TAG} type="project-message"`)) this.origins.set(sessionKey, owner);
    else this.origins.delete(sessionKey);
    return notes;
  }

  /** The conversation whose message the turn now running on `sessionKey` read, or undefined. */
  of(sessionKey: string): string | undefined {
    return this.origins.get(sessionKey);
  }
}
