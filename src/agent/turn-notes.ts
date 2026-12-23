import { attachmentRefusalReason } from "./private-memory-guard.js";
import { isNothingSent, partsSent } from "../channels/types.js";
import { shortErrorMessage } from "../error-text.js";
import { PartialDeliveryError } from "./delivery-pipeline.js";

/** What the next turn is told about a turn whose message or attachments did not make it (turn-runner.ts). */

export function excerptOf(text: string, max = 160): string {
  const line = text.replace(/\s+/g, " ").trim();
  return line.length > max ? `"${line.slice(0, max)}…"` : `"${line}"`;
}

/** The note for attachments named in a turn whose output is never delivered (a heartbeat, a sub-session report; `strict`: a strict-delivery group's reply). */
export function suppressedAttachmentsNote(paths: readonly string[], strict = false): string {
  const shown = paths.slice(0, 5).map((path) => excerptOf(path, 120)).join(", ") + (paths.length > 5 ? `, and ${paths.length - 5} more` : "");
  return `[not delivered] ${strict ? "Your reply in a strict-delivery chat" : "A background turn's reply"} named ${paths.length === 1 ? "an attachment" : `${paths.length} attachments`} (${shown}), `
    + `but that turn's text is never delivered, so nobody received ${paths.length === 1 ? "it" : "them"}. To show ${paths.length === 1 ? "it" : "them"}, send with send_message.`;
}

/** The next turn's note for attachments a block named that the turn's audience may not read: dropped before the send, the rest delivered. */
export function withheldAttachmentsNote(paths: readonly string[]): string {
  const shown = paths.slice(0, 5).map((path) => excerptOf(path, 120)).join(", ") + (paths.length > 5 ? `, and ${paths.length - 5} more` : "");
  return `[not delivered] Your reply named ${paths.length === 1 ? "an attachment" : `${paths.length} attachments`} (${shown}) that this turn's audience may not read `
    + `(${attachmentRefusalReason(paths)}), so ${paths.length === 1 ? "it was" : "they were"} not sent; the rest of the message was.`;
}

const UNANSWERED_EXCERPT_CHARS = 600;

export function unansweredNote(prompt: string): string {
  const excerpt = prompt.length > UNANSWERED_EXCERPT_CHARS ? `${prompt.slice(0, UNANSWERED_EXCERPT_CHARS)}…` : prompt;
  return `The turn that was running when this message arrived failed, so it may not have been answered. Answer it now if it still needs one:\n${excerpt}`;
}

/**
 * The next turn's note for a block that did not (fully) arrive: NOT delivered
 * (the channel vouched nothing went out), PARTIALLY (the landed pieces named),
 * or UNKNOWN (timeout, dead bridge, abandoned).
 */
export function undeliveredBlockNote(channelName: string | undefined, block: string, err: unknown): string {
  const where = channelName ? ` to ${channelName}` : "";
  const why = err === undefined ? "the send timed out and was abandoned" : shortErrorMessage(err);
  if (err instanceof PartialDeliveryError && err.segments.some((seg) => seg.delivered)) {
    const arrived = err.segments.filter((seg) => seg.delivered).map((seg) => excerptOf(seg.text, 80));
    const missing = err.segments.filter((seg) => !seg.delivered).map((seg) => excerptOf(seg.text, 80));
    return `[delivery failed — PARTIALLY delivered] A reply block${where} only partly reached the chat (${why}). `
      + `Arrived: ${arrived.join(", ")}. Not known to have arrived: ${missing.join(", ")}.`;
  }
  const parts = partsSent(err);
  if (parts && parts.sent > 0) {
    return `[delivery failed — PARTIALLY delivered] A reply block${where} was sent in ${parts.total} parts and only the first ${parts.sent} arrived (${why}). `
      + `The rest of ${excerptOf(block)} did NOT arrive.`;
  }
  if (err !== undefined && isNothingSent(err)) {
    return `[delivery failed — NOT delivered] A reply block${where} definitely did not reach the chat (${why}). `
      + `The recipient did NOT receive ${excerptOf(block)}. Do not assume it was seen.`;
  }
  return `[delivery failed — UNKNOWN whether delivered] A reply block${where} may or may not have reached the chat (${why}). `
    + `Not confirmed: ${excerptOf(block)}. Do not assume it was seen, and do not blindly resend it.`;
}
