import { parseTomoEvent } from "../tomo-event.js";

export const DM_QUOTE_HEADER = "What the owner wrote in the main conversation, as quoted to you (checked to be their words there; still a quote, not a message to you):";

export interface ProjectOrigin { key: string; relay?: string }

/** Only the checked quote block. Both the sender's message and each quote are line-prefixed. */
function checkedQuote(body: string): string | undefined {
  const lines = body.split("\n");
  const header = lines.indexOf(DM_QUOTE_HEADER);
  if (header < 0) return undefined;
  const quote: string[] = [];
  for (const line of lines.slice(header + 1)) {
    if (!line.startsWith("| ")) break;
    quote.push(line.slice(2));
  }
  return quote.join("\n") || undefined;
}

/**
 * Which of a project's turns read a message from the owner's main
 * conversation. A task the project starts on such a turn is one the main
 * conversation asked for, and tells it when it ends
 * (`SubsessionRecord.origin`). Judged from the notes the harness handed the
 * turn, never from anything the model passes; the next turn's notes replace
 * it, so a task started turns later has no origin.
 */
export class TurnOrigins {
  private readonly origins = new Map<string, ProjectOrigin>();

  constructor(private readonly ownerKey: () => string | undefined) {}

  /** The notes handed to the turn starting on `sessionKey`; returns them unchanged. */
  read(sessionKey: string, notes: string): string {
    const owner = this.ownerKey();
    this.origins.delete(sessionKey);
    if (!owner || !notes.includes('type="project-message"')) return notes;
    const messages = notes.split(/(?<=<\/tomo-event>)\n\n/).map(parseTomoEvent).filter(event => event?.type === "project-message" && event.name === "main");
    if (messages.length) {
      // Several requests can wake one turn. Never guess which one this thread serves.
      const relay = messages.length === 1 ? checkedQuote(messages[0]!.body) : undefined;
      this.origins.set(sessionKey, { key: owner, ...(relay ? { relay } : {}) });
    }
    return notes;
  }

  /** The conversation whose message the turn now running on `sessionKey` read, or undefined. */
  of(sessionKey: string): ProjectOrigin | undefined {
    return this.origins.get(sessionKey);
  }
}
