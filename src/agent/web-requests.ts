/**
 * The owner session's side of the web channel's request journal: which
 * browser requests reached the transcript, and the note for the ones a
 * restart cut off.
 */
import { log } from "../logger.js";
import type { OwnerRouter } from "../router.js";
import type { OwnerQuestion } from "../owner-questions/store.js";
import type { SessionStore } from "../sessions/index.js";
import { formatTomoEvent, neutralizeTomoEventTags } from "../tomo-event.js";

/**
 * Which of these browser requests already have their user message in the
 * owner session's transcript (its recent tail). Read-only; a request not
 * found keeps its interrupted text until the owner deals with it.
 */
export function recordedWebRequests(router: Pick<OwnerRouter, "resolve">, sessions: Pick<SessionStore, "get">, requestIds: string[], chatId: string): Set<string> {
  if (requestIds.length === 0) return new Set();
  const wanted = new Set(requestIds);
  try {
    const key = router.resolve("web", chatId, false).sessionKey;
    return new Set(sessions.get(key).messages.flatMap((m) => m.role === "user" && m.requestId && wanted.has(m.requestId) ? [m.requestId] : []));
  } catch (err) {
    // Found as none: each keeps its interrupted text, the safe side.
    log.warn({ err }, "Could not read the owner's transcript to match browser requests; treating them as not recorded");
    return new Set();
  }
}

/**
 * Is the browser request that answered `question` in the conversation it was
 * asked in? Undefined when that cannot be told: "no" takes the question's own
 * record among what was read, since the answer's comes after it. The recent
 * tail alone, or nothing (as a transcript that cannot be opened reads), is no
 * evidence that the answer is missing.
 */
export function answerRecorded(sessions: Pick<SessionStore, "get">, question: Pick<OwnerQuestion, "id" | "conversation">, request: string): boolean | undefined {
  try {
    const { messages } = sessions.get(question.conversation);
    if (messages.some((m) => m.role === "user" && (m.requestId === request || m.picked?.id === question.id))) return true;
    return messages.some((m) => m.asks === question.id) ? false : undefined;
  } catch (err) {
    log.warn({ err, id: question.id }, "Could not read whether the answer to a question arrived; it stays answered");
    return undefined;
  }
}

/** The owner session's note about browser messages a restart left unanswered (at least one). */
export function interruptedWebRequestsNote(items: Array<{ timestamp: number; text?: string }>): string {
  const quoted = items.slice(-3).map((item) => item.text ? `- "${neutralizeTomoEventTags(item.text.replace(/\s+/g, " ").slice(0, 160))}"` : "- (text not kept)");
  return formatTomoEvent("web",
    `${items.length} message${items.length === 1 ? "" : "s"} sent from the browser ${items.length === 1 ? "was" : "were"} accepted before Tomo restarted and never answered${items.length > 3 ? " (latest three)" : ""}:\n${quoted.join("\n")}\n`
    + "They were not re-run automatically: one may already have been partly acted on. The browser marks them interrupted. If one still matters, check what was done and mention it to the owner before acting on it.",
    { name: "interrupted" });
}
