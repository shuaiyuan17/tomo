import type { HistoryPage, WebRequest } from "../../src/web/protocol.js";
import { i18n } from "./i18n/index.js";

/** Request and turn ids of assistant replies the canonical history records. */
export function recordedReplyIds(history: HistoryPage): Set<string> {
  return new Set(history.messages.filter((m) => m.role === "assistant").flatMap((m) => [m.requestId, m.turnId]).filter((id): id is string => !!id));
}
/** Messages this owner sent from the browser that the transcript does not show yet (#381). */
export function pendingUserMessages(requests: WebRequest[], history: HistoryPage, sessionId: string, withImages: ReadonlySet<string> = new Set()): WebRequest[] {
  const recorded = new Set(history.messages.filter((m) => m.role === "user").map((m) => m.requestId));
  // An image- or file-only message has no text, but this tab still shows its bubble (with the attachments).
  // A reaction has no text either: it shows as a tapback line.
  return requests.filter((r) => r.sessionId === sessionId && (r.text || r.images?.length || r.files?.length || r.reply?.reaction || withImages.has(r.requestId)) && !recorded.has(r.requestId) && r.state !== "refused");
}
export function pendingLabel(request: WebRequest): string {
  if (request.joined) return i18n.t("chat:pending.joined");
  switch (request.state) {
    case "queued": return i18n.t("chat:pending.queued");
    case "running": case "completed": return i18n.t("chat:pending.sent");
    case "failed": return i18n.t("chat:pending.failed");
    case "refused": return i18n.t("chat:pending.refused");
    case "unknown": return i18n.t("chat:pending.unknown");
    case "interrupted": return i18n.t("chat:pending.interrupted");
  }
}
/**
 * Badge for a recorded history bubble whose request did not end cleanly, by
 * requestId — every such bubble, not just the latest request.
 */
export function historyBadge(requestId: string | undefined, requests: WebRequest[]): string | undefined {
  if (!requestId) return undefined;
  const state = requests.find((r) => r.requestId === requestId)?.state;
  return state === "interrupted" ? i18n.t("chat:pending.badgeInterrupted") : state === "unknown" ? i18n.t("chat:pending.badgeUnknown") : undefined;
}
/** An interrupted request the owner can still resend or dismiss (it has its text). */
export function awaitingOwner(request: WebRequest): boolean {
  return request.state === "interrupted" && request.text !== undefined;
}

/** How many settled requests the browser keeps; unsettled and awaiting-owner ones never count. */
export const MAX_KEPT_REQUESTS = 128;
/**
 * Bound the browser's request list without ever dropping a request that is
 * still in flight or an interrupted one awaiting the owner: those only leave
 * when the daemon says they are settled or resolved.
 */
export function trimRequests(requests: WebRequest[]): WebRequest[] {
  const keep = (r: WebRequest) => awaitingOwner(r) || r.state === "queued" || r.state === "running";
  const others = requests.filter((r) => !keep(r));
  const drop = new Set(others.slice(0, Math.max(0, others.length - MAX_KEPT_REQUESTS)));
  return requests.filter((r) => !drop.has(r));
}

/**
 * Is `sent` still a resend of the interrupted `original` — the same text, or
 * the owner's edit of it — rather than something else typed over it? An edit
 * keeps at least half of the original's words; replacing the draft with other
 * content does not.
 */
export function isResendOf(original: string, sent: string): boolean {
  const a = original.trim(); const b = sent.trim();
  if (!a || !b) return false;
  if (a === b) return true;
  const words = (text: string) => text.toLowerCase().split(/\s+/u).filter(Boolean);
  const originalWords = words(a);
  // Text without spaces (e.g. Chinese) has one "word": compare characters.
  if (originalWords.length < 4) {
    const chars = new Set([...b]);
    const shared = [...a].filter((c) => chars.has(c)).length;
    return shared / [...a].length >= 0.5;
  }
  const sentWords = new Set(words(b));
  return originalWords.filter((w) => sentWords.has(w)).length / originalWords.length >= 0.5;
}

/** An interrupted request the owner is resending from the composer. */
/**
 * `imageKeys` / `fileKeys`: the tray items its images / files were re-attached
 * as (a message without text is a resend by these). `restoring`: its images
 * are still being read back — not sendable yet, and never counted as the resend.
 * `expected`: how many attachments the ORIGINAL had (images + files) — the
 * resend counts only if every one of them came back and was sent.
 */
export interface Resend { requestId: string; original: string; imageKeys?: string[]; fileKeys?: string[]; restoring?: boolean; expected?: number;
  /** Which restore this is (one per Resend click): a late result for an earlier one must never land on this one. */
  token?: number }
/**
 * A restore's result (the keys its images were re-attached as), applied only
 * to the resend that started it: if the owner has since resent another
 * message, cancelled, or sent, the current resend is returned unchanged.
 */
export function applyRestored(current: Resend | null, token: number, imageKeys: string[]): Resend | null {
  if (!current || current.token !== token) return current;
  return { ...current, imageKeys, restoring: false };
}
/** After a send was accepted: clear the resend it was sent as — not another one the owner started meanwhile. */
export function resendAfterSend(current: Resend | null, sentAs: Resend | null): Resend | null {
  if (!current) return null;
  return sentAs && current.requestId === sentAs.requestId && current.token === sentAs.token ? null : current;
}
/** Attachments of the original that did not make it back into the tray (a failed read, a full tray). */
export function missingAttachments(resend: Resend | null): number {
  if (!resend || resend.restoring) return 0;
  return Math.max(0, (resend.expected ?? 0) - attachedKeys(resend).length);
}
const attachedKeys = (resend: Resend) => [...(resend.imageKeys ?? []), ...(resend.fileKeys ?? [])];
/** Clearing the composer cancels a resend; editing it does not (nor does an image-only one's empty draft). */
export function resendAfterDraftChange(resend: Resend | null, draft: string): Resend | null {
  return resend && (draft.trim() || attachedKeys(resend).length || resend.restoring) ? resend : null;
}
/**
 * The interrupted request to dismiss once `sent` was ACCEPTED — only if it
 * really was that message: its text (or an edit of it), or, for one without
 * text, at least one of its re-attached images or files (`sentKeys`: the tray items sent).
 * Only once its attachments were all restored, and only if the send took
 * every one of them: a send that left one behind keeps the original queued.
 */
export function dismissAfterAcceptedSend(resend: Resend | null, sent: string, sentKeys: readonly string[] = []): string | null {
  if (!resend || resend.restoring) return null;
  // Judged against the original's attachments, not what happened to come back.
  if (missingAttachments(resend) > 0) return null;
  if (!attachedKeys(resend).every((key) => sentKeys.includes(key))) return null;
  if (isResendOf(resend.original, sent)) return resend.requestId;
  if (!resend.original.trim() && attachedKeys(resend).some((key) => sentKeys.includes(key))) return resend.requestId;
  return null;
}

/**
 * The draft once a message sent from it was accepted: what was sent leaves,
 * whatever the owner typed after it (while the send was out) stays. A draft
 * that no longer starts with the sent text (the owner edited it) is kept whole.
 */
export function draftAfterSend(draft: string, sent: string): string {
  const text = sent.trim();
  // Attachments sent with no text: blank space left in the field went with them.
  if (!text) return draft.trim() ? draft : "";
  const rest = draft.trimStart();
  return rest.startsWith(text) ? rest.slice(text.length).trimStart() : draft;
}
/**
 * A send whose answer never came, now seen in the request stream: `cleared`,
 * it was accepted and its text leaves the draft (as `checkOutcome` would);
 * `resolved`, the "may have arrived" question is answered. Not yet seen:
 * nothing is known.
 */
export function streamOutcome(request: WebRequest | undefined): { cleared: boolean; resolved: boolean } {
  if (!request) return { cleared: false, resolved: false };
  return { cleared: !["unknown", "refused", "interrupted"].includes(request.state), resolved: request.state !== "unknown" };
}

/**
 * The read receipt under one of the owner's own messages, by requestId:
 * "queued" while it waits behind the running turn, "sent" once handed over,
 * "read" when the agent's turn has consumed it. A message with no request
 * this page knows (history, a reload after the daemon restarted) counts as
 * read. A request that did not end cleanly shows no receipt (its own badge
 * says what happened). An SDK too old to report reads leaves a sent message
 * at "sent".
 */
export type ReadReceipt = "queued" | "sent" | "read";
export function readReceipt(requestId: string | undefined, requests: WebRequest[]): ReadReceipt | undefined {
  if (!requestId) return undefined;
  const request = requests.find((r) => r.requestId === requestId);
  if (!request || request.read) return "read";
  if (request.state === "queued") return request.joined ? "sent" : "queued";
  return request.state === "running" || request.state === "completed" ? "sent" : undefined;
}
