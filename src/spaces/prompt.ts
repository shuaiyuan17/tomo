import { neutralizeTomoEventTags } from "../tomo-event.js";

/**
 * A space's whole static prompt: a short frame and the owner's instructions.
 * No persona files, memory or roster, and nothing about tools: it has none.
 * The instructions are the owner's own text, still neutralized so they
 * cannot pose as a harness event. The title stays out: renaming a space
 * should not need a new conversation.
 */
export function buildSpacePrompt(instructions: string): string {
  instructions = instructions.trim();
  const frame = "You are in a space the owner made: its own conversation, apart from the owner's other chats. You have no memory of them, no files and no tools here. Reply in plain text.";
  return instructions === ""
    ? `${frame}\n\nThe owner has not written instructions for this space yet: be helpful and brief.`
    : `${frame}\n\nThe owner's instructions for this space:\n\n${neutralizeTomoEventTags(instructions)}`;
}
