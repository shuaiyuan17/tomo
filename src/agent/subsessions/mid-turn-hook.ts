/**
 * Hands a task's turn in flight what was sent to it since the turn began, at
 * its next tool boundary: the same point the owner's session steers a message
 * in, but pulled by a PostToolBatch hook rather than queued as a CLI message.
 * A queued message the turn ends before would become a turn of the CLI's own,
 * outside the task's driver, which sends the input again; pulled, input the
 * turn never reaches a tool boundary for simply stays for the next turn.
 */
import { log } from "../../logger.js";

export function taskMidTurnInputHooks(take: () => string | undefined, sessionKey: string) {
  return {
    PostToolBatch: [{
      hooks: [async (input?: { agent_id?: string }) => {
        // A subagent's batch: its context is not the task's conversation.
        if (input?.agent_id) return {};
        let text: string | undefined;
        try {
          text = take();
        } catch (err) {
          log.warn({ err, key: sessionKey }, "Could not hand a sub-session its new input mid-turn; it waits for the next turn");
          return {};
        }
        if (!text) return {};
        return {
          hookSpecificOutput: {
            hookEventName: "PostToolBatch" as const,
            additionalContext: text,
          },
        };
      }],
    }],
  };
}
