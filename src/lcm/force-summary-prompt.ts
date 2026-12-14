import type { StretchForSummary } from "./force-compact.js";

/**
 * What a forced compaction's summary call is told: the system prompt and the
 * prompt around the stretch. One text for every runtime that writes such a
 * summary (`force-summarizer.ts` through the Claude SDK; the OpenCode
 * runtime through a one-off session of the session's own model).
 */
/** How long one summary call may take before it counts as failed. */
export const FORCE_SUMMARY_TIMEOUT_MS = 5 * 60 * 1000;

export const FORCE_SUMMARY_SYSTEM_PROMPT = [
  "You write a compact summary block that will REPLACE a stretch of an assistant's conversation history.",
  "The assistant (Tomo) will read your block instead of the original messages, so write it as Tomo's own note-to-self:",
  "dated facts, decisions, commitments and open threads, names, numbers, links, file paths, and short quotes where the exact words matter.",
  "Prefer concrete over abstract; drop chit-chat and tool noise. Keep the language(s) the conversation used.",
  "No preamble, no closing remarks, no headings about yourself — output only the block text.",
  "Aim for at most about 1500 words.",
].join(" ");

/** The prompt of one summary call: the stretch's original text and what it is. */
export function forceSummaryPrompt(stretch: StretchForSummary): string {
  return [
    `Conversation stretch to summarize: ${stretch.from} → ${stretch.to} (${stretch.events} events, ${stretch.label}).`,
    "",
    "<conversation>",
    stretch.text,
    "</conversation>",
    "",
    "Write the summary block now.",
  ].join("\n");
}
