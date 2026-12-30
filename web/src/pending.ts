import type { HistoryPage, WebRequest } from "../../src/web/protocol.js";
import { NOTHING_GONE, type Gone } from "./use-history.js";
import { i18n } from "./i18n/index.js";

/** Request and turn ids of assistant replies the canonical history records. `gone`: recorded, but no longer loaded. */
export function recordedReplyIds(history: HistoryPage, gone: Gone = NOTHING_GONE): Set<string> {
  return new Set([...gone.replies, ...history.messages.filter((m) => m.role === "assistant").flatMap((m) => [m.requestId, m.turnId]).filter((id): id is string => !!id)]);
}
export function pendingUserMessages(requests: WebRequest[], history: HistoryPage, sessionId: string, withImages: ReadonlySet<string> = new Set(), gone: Gone = NOTHING_GONE): WebRequest[] {
  const recorded = new Set(history.messages.filter((m) => m.role === "user").map((m) => m.requestId));
  // Attachment-only messages and reactions have no text but still show.
  return requests.filter((r) => r.sessionId === sessionId && !r.picked && (r.text || r.images?.length || r.files?.length || r.reply?.reaction || withImages.has(r.requestId)) && !recorded.has(r.requestId) && !gone.sent.has(r.requestId) && r.state !== "refused");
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
/** Every bubble whose request did not end cleanly, not just the latest. */
export function historyBadge(requestId: string | undefined, requests: WebRequest[]): string | undefined {
  if (!requestId) return undefined;
  const state = requests.find((r) => r.requestId === requestId)?.state;
  return state === "interrupted" ? i18n.t("chat:pending.badgeInterrupted") : state === "unknown" ? i18n.t("chat:pending.badgeUnknown") : undefined;
}
export function awaitingOwner(request: WebRequest): boolean {
  return request.state === "interrupted" && request.text !== undefined;
}

/** Settled requests kept; unsettled and awaiting-owner ones never count. */
export const MAX_KEPT_REQUESTS = 128;
/** In-flight and awaiting-owner requests leave only when the daemon says they are settled or resolved. */
export function trimRequests(requests: WebRequest[]): WebRequest[] {
  const keep = (r: WebRequest) => awaitingOwner(r) || r.state === "queued" || r.state === "running";
  const others = requests.filter((r) => !keep(r));
  const drop = new Set(others.slice(0, Math.max(0, others.length - MAX_KEPT_REQUESTS)));
  return requests.filter((r) => !drop.has(r));
}

/** A request already listed keeps its place, so the list stays in the order they were sent. */
export function putRequest(requests: WebRequest[], request: WebRequest): WebRequest[] {
  const known = requests.some((r) => r.requestId === request.requestId);
  return trimRequests(known ? requests.map((r) => r.requestId === request.requestId ? request : r) : [...requests, request]);
}

/**
 * The conversation's latest request. An interrupted one stands only until the owner writes again, from any
 * channel. The history says so: a snapshot carries an interrupted request for days, but not the settled ones after it.
 */
export function latestRequest(requests: WebRequest[], history: HistoryPage, sessionId: string): WebRequest | undefined {
  const latest = requests.filter((r) => r.sessionId === sessionId).at(-1);
  if (latest?.state !== "interrupted") return latest;
  // Dealt with, and further back than what is loaded: what the owner wrote after it may be back there too.
  if (!awaitingOwner(latest) && history.nextCursor !== null && !history.messages.some((m) => m.requestId === latest.requestId)) return undefined;
  const sentAt = latest.timestamp ?? Infinity;
  const wroteSince = history.messages.some((m) => m.role === "user" && (!m.group || m.group.owner) && m.requestId !== latest.requestId && m.timestamp > sentAt);
  return wroteSince ? undefined : latest;
}

/** An edit of the original keeps at least half of its words; other content typed over it does not. */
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

/**
 * An interrupted request being resent from the composer. `imageKeys` / `fileKeys`: the re-attached tray
 * items. `restoring`: images still being read back, not sendable. `expected`: the original's attachment
 * count; the resend counts only if every one came back and was sent.
 */
export interface Resend { requestId: string; original: string; imageKeys?: string[]; fileKeys?: string[]; restoring?: boolean; expected?: number;
  /** One per Resend click: a late result for an earlier restore must never land on this one. */
  token?: number }
/** Applied only to the resend that started it. */
export function applyRestored(current: Resend | null, token: number, imageKeys: string[]): Resend | null {
  if (!current || current.token !== token) return current;
  return { ...current, imageKeys, restoring: false };
}
/** Clears the resend it was sent as, not another started meanwhile. */
export function resendAfterSend(current: Resend | null, sentAs: Resend | null): Resend | null {
  if (!current) return null;
  return sentAs && current.requestId === sentAs.requestId && current.token === sentAs.token ? null : current;
}
export function missingAttachments(resend: Resend | null): number {
  if (!resend || resend.restoring) return 0;
  return Math.max(0, (resend.expected ?? 0) - attachedKeys(resend).length);
}
const attachedKeys = (resend: Resend) => [...(resend.imageKeys ?? []), ...(resend.fileKeys ?? [])];
/** Clearing the composer cancels a resend; editing it does not (nor does an image-only one's empty draft). */
export function resendAfterDraftChange(resend: Resend | null, draft: string): Resend | null {
  return resend && (draft.trim() || attachedKeys(resend).length || resend.restoring) ? resend : null;
}
/** Only if it really was that message (its text or an edit, or one of its re-attachments) and the send took every attachment. */
export function dismissAfterAcceptedSend(resend: Resend | null, sent: string, sentKeys: readonly string[] = []): string | null {
  if (!resend || resend.restoring) return null;
  // Judged against the original's attachments, not what happened to come back.
  if (missingAttachments(resend) > 0) return null;
  if (!attachedKeys(resend).every((key) => sentKeys.includes(key))) return null;
  if (isResendOf(resend.original, sent)) return resend.requestId;
  if (!resend.original.trim() && attachedKeys(resend).some((key) => sentKeys.includes(key))) return resend.requestId;
  return null;
}

/** What was typed while the send was out stays; a draft that no longer starts with the sent text is kept whole. */
export function draftAfterSend(draft: string, sent: string): string {
  const text = sent.trim();
  // Attachments sent with no text: blank space left in the field went with them.
  if (!text) return draft.trim() ? draft : "";
  const rest = draft.trimStart();
  return rest.startsWith(text) ? rest.slice(text.length).trimStart() : draft;
}
/** What a message is made of: its text, attachments, what it answers or asks about, the interrupted one it resends. */
export interface MessageContent { text: string; keys: readonly string[]; replyTo: object | null; asking: object | null; resending: Resend | null }
/**
 * What pressing Send stood for, to tell whether it still does: the composer's content less what `before`, still on
 * its way, takes with it. A resend's images may be read back meanwhile; one that does not come back is a change.
 */
export function pressedContent(now: MessageContent, before: { text: string; sentKeys: readonly string[]; sentAs: Resend | null; replyTo: object | null; asking?: object | null } | null) {
  const resend = before ? resendAfterSend(now.resending, before.sentAs) : now.resending;
  const keys = before ? now.keys.filter((key) => !before.sentKeys.includes(key)) : now.keys;
  const back = resend?.restoring ? [] : resend?.imageKeys ?? [];
  return {
    text: before ? draftAfterSend(now.text, before.text) : now.text,
    keys: keys.filter((key) => !back.includes(key)),
    replyTo: before && now.replyTo === before.replyTo ? null : now.replyTo,
    asking: before && now.asking === (before.asking ?? null) ? null : now.asking,
    resend: resend?.token,
    missing: missingAttachments(resend) + back.filter((key) => !keys.includes(key)).length,
  };
}
export type PressedContent = ReturnType<typeof pressedContent>;
export function samePressed(a: PressedContent, b: PressedContent): boolean {
  return a.text === b.text && a.replyTo === b.replyTo && a.asking === b.asking && a.resend === b.resend && a.missing === b.missing
    && a.keys.length === b.keys.length && a.keys.every((key, i) => key === b.keys[i]);
}
/** A held send goes within this long, or not at all: later, nobody expects it any more. */
export const HELD_SEND_MS = 2 * 60_000;
/** A send whose answer never came, seen in the request stream: `cleared` as `checkOutcome` would; `resolved`, "may have arrived" is answered. */
export function streamOutcome(request: WebRequest | undefined): { cleared: boolean; resolved: boolean } {
  if (!request) return { cleared: false, resolved: false };
  return { cleared: !["unknown", "refused", "interrupted"].includes(request.state), resolved: request.state !== "unknown" };
}

/**
 * A message with no request this page knows (history, a daemon restart) counts as read; one that did not
 * end cleanly shows none (its badge says why). An SDK too old to report reads leaves it at "sent".
 */
export type ReadReceipt = "queued" | "sent" | "read";
export function readReceipt(requestId: string | undefined, requests: WebRequest[]): ReadReceipt | undefined {
  if (!requestId) return undefined;
  const request = requests.find((r) => r.requestId === requestId);
  if (!request || request.read) return "read";
  if (request.state === "queued") return request.joined ? "sent" : "queued";
  return request.state === "running" || request.state === "completed" ? "sent" : undefined;
}
