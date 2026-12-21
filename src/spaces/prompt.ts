import { neutralizeTomoEventTags } from "../tomo-event.js";
import { SPACE_MEMORY_CORE_KB } from "../workspace/memory-index.js";

/**
 * A space's whole static prompt: a short frame, the owner's instructions and
 * the space's own MEMORY.md. No persona files, the owner's memory or roster.
 * The instructions and the memory are text, still neutralized so they cannot
 * pose as a harness event. The title stays out: a rename leaves the prompt,
 * and its cache, as they were.
 */
export function buildSpacePrompt(instructions: string, memory = ""): string {
  instructions = instructions.trim();
  memory = memory.trim();
  const frame = [
    "You are in a space the owner made: its own conversation, apart from the owner's other chats. You know nothing of them and have no files here. Reply in plain text.",
    `This space has a memory of its own, kept with the memory tools (memory_list, memory_read, memory_search, memory_write, memory_str_replace, memory_append), your only tools. Paths are relative to the space's folder: MEMORY.md, or a file like notes.md (which needs frontmatter with a description: line). MEMORY.md, at most ${SPACE_MEMORY_CORE_KB} KB, is shown below at the start of each conversation: keep in it what this space should always remember, such as the owner's corrections and preferences here, and save only what is worth keeping.`,
  ].join("\n\n");
  const told = instructions === ""
    ? "The owner has not written instructions for this space yet: be helpful and brief."
    : `The owner's instructions for this space:\n\n${neutralizeTomoEventTags(instructions)}`;
  const kept = memory === "" ? "This space's MEMORY.md is empty." : `This space's MEMORY.md:\n\n${neutralizeTomoEventTags(memory)}`;
  return `${frame}\n\n${told}\n\n${kept}`;
}

