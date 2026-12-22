import type { ReplyTarget } from "./types.js";

export interface ParsedSessionKey {
  channelName: string;
  chatId: string;
}

export function isDmSessionKey(key: string): boolean {
  return key.startsWith("dm:");
}

/**
 * `task:<id>`, ids unique across every owning scope; the parent lives only in
 * the task record. A task key has no chat, so no reply target comes from it.
 */
const TASK_SESSION_KEY_PREFIX = "task:";

export function isTaskSessionKey(key: string): boolean {
  return key.startsWith(TASK_SESSION_KEY_PREFIX);
}

export function taskSessionKey(id: string): string {
  return `${TASK_SESSION_KEY_PREFIX}${id}`;
}

const TASK_ID_RE = /^s[1-9][0-9]*$/;

/** The short ids the sub-session store hands out: `s1`, `s2`, … */
export function isWellFormedTaskId(id: string): boolean {
  return TASK_ID_RE.test(id);
}

export function taskIdFromSessionKey(key: string): string | undefined {
  if (!isTaskSessionKey(key)) return undefined;
  const id = key.slice(TASK_SESSION_KEY_PREFIX.length);
  return isWellFormedTaskId(id) ? id : undefined;
}

/**
 * `space:<id>`: a conversation the owner made, written only by the owner
 * from the web. Like a task key it has no chat, so it is never a raw key.
 */
const SPACE_SESSION_KEY_PREFIX = "space:";

export function isSpaceSessionKey(key: string): boolean {
  return key.startsWith(SPACE_SESSION_KEY_PREFIX);
}

export function spaceSessionKey(id: string): string {
  return `${SPACE_SESSION_KEY_PREFIX}${id}`;
}

const SPACE_ID_RE = /^c[1-9][0-9]*$/;

/** The short ids the space store hands out: `c1`, `c2`, … */
export function isWellFormedSpaceId(id: string): boolean {
  return SPACE_ID_RE.test(id);
}

export function spaceIdFromSessionKey(key: string): string | undefined {
  if (!isSpaceSessionKey(key)) return undefined;
  const id = key.slice(SPACE_SESSION_KEY_PREFIX.length);
  return isWellFormedSpaceId(id) ? id : undefined;
}

export type SessionKind = "owner-dm" | "group" | "task" | "space" | "raw";

/** Switch on this rather than chain predicates, so a new kind cannot fall through to "raw DM". */
export function sessionKind(key: string): SessionKind {
  if (isDmSessionKey(key)) return "owner-dm";
  if (isTaskSessionKey(key)) return "task";
  if (isSpaceSessionKey(key)) return "space";
  if (isGroupSessionKey(key)) return "group";
  return "raw";
}

/** Canonical dm key: `dm:` + a slug. Narrow on purpose (see isCanonicalDmSessionKey). */
const CANONICAL_DM_KEY_RE = /^dm:[a-z0-9_-]+$/;

/**
 * For decisions where `dm:` grants authority, not routing (`canManageJob`).
 * `isDmSessionKey` stays a prefix test because `dm:two words` is a real key;
 * this fails closed on a non-canonical one.
 */
export function isCanonicalDmSessionKey(key: string): boolean {
  return CANONICAL_DM_KEY_RE.test(key.trim().toLowerCase());
}

export function dmIdentityFromSessionKey(key: string): string | undefined {
  return isDmSessionKey(key) ? key.slice(3) : undefined;
}

export function dmSessionKeyForIdentity(identityName: string): string {
  return `dm:${identityName.toLowerCase()}`;
}

/** A chat's own key, "<channel>:<chatId>": a group's session, a summon, a pause. As given, no case folding. */
export function rawSessionKey(channelName: string, chatId: string): string {
  return `${channelName}:${chatId}`;
}

/** Parse a raw "<channel>:<chatId>" session key. Returns undefined for dm:, task: and space: keys. */
export function parseRawSessionKey(key: string): ParsedSessionKey | undefined {
  if (isDmSessionKey(key) || isTaskSessionKey(key) || isSpaceSessionKey(key)) return undefined;
  const colonIdx = key.indexOf(":");
  if (colonIdx < 0) return undefined;
  const channelName = key.slice(0, colonIdx);
  const chatId = key.slice(colonIdx + 1);
  if (!channelName || !chatId) return undefined;
  return { channelName, chatId };
}

/** Build a ReplyTarget from any explicit raw session key, including groups. */
export function replyTargetFromRawSessionKey(key: string): ReplyTarget | undefined {
  const parsed = parseRawSessionKey(key);
  return parsed ? { channelName: parsed.channelName, chatId: parsed.chatId } : undefined;
}

/** Never a group. */
export function privateReplyTargetFromSessionKey(key: string): ReplyTarget | undefined {
  const parsed = parseRawSessionKey(key);
  if (!parsed) return undefined;
  if (isGroupSessionKey(key)) return undefined;
  return { channelName: parsed.channelName, chatId: parsed.chatId };
}

/**
 * Exact match, plus iMessage handles and DM GUIDs by identifier on both sides
 * (config binds "+15551234567", the provider keys "any;-;+15551234567").
 * Every binding comparison uses this: a bare `===` misses iMessage.
 */
export function matchesChannelBinding(channelName: string, chatId: string, bound: string | undefined): boolean {
  if (bound === undefined || bound === "") return false;
  if (bound === chatId) return true;
  if (channelName === "imessage") {
    // Group GUIDs stay exact, so a group never matches a DM binding.
    if (isImessageGroupGuid(bound) || isImessageGroupGuid(chatId)) return false;
    return imessageHandlesMatch(bound, chatId);
  }
  return false;
}

/** An iMessage group chat GUID (`<svc>;+;<id>`), by the GUID alone: what admission (OwnerRouter.isAllowed) goes by. */
export function isImessageGroupGuid(id: string): boolean {
  return id.includes(";+;");
}

/**
 * The one normal form for an iMessage DM handle, so config and chat.db
 * formatting never break the owner match: a DM GUID becomes its handle,
 * `tel:`/`sms:`/`mailto:` go, emails are lowercased, phones keep digits and a
 * leading `+`. Group GUIDs come back only trimmed.
 */
export function normalizeImessageHandle(raw: string): string {
  let value = raw.trim();
  if (isImessageGroupGuid(value)) return value;
  if (value.includes(";-;")) value = (extractImessageIdentifier(value) ?? value).trim();
  // After the GUID is reduced: the scheme can sit on the handle inside it
  // (`iMessage;-;tel:+1…`) as well as on a bare handle.
  value = value.replace(HANDLE_URI_SCHEME_RE, "").trim();
  if (value.includes("@")) return value.toLowerCase();
    // Only phone-shaped values become digits, so unrelated ids sharing digits never fold together.
  if (!PHONE_SHAPED_RE.test(value)) return value;
  const digits = value.replace(/\D/g, "");
  if (!digits) return value;
  if (value.startsWith("+")) return `+${digits}`;
  // No "+": only 11 digits starting with 1 (NANP) become E.164; "4695550123" must never match Sweden's "+4695550123".
  if (digits.length === 11 && digits.startsWith("1")) return `+${digits}`;
  return digits;
}

const PHONE_SHAPED_RE = /^\+?[\d\s().-]+$/;
const HANDLE_URI_SCHEME_RE = /^(?:tel|sms|mailto):/i;

/** Normal forms exactly equal: stripping "+" would match across countries. */
export function imessageHandlesMatch(a: string, b: string): boolean {
  const na = normalizeImessageHandle(a);
  const nb = normalizeImessageHandle(b);
  return na !== "" && na === nb;
}

/** The legacy per-channel sessions a new `dm:` session adopts. Never groups. */
export function legacySessionKeysForBinding(keys: Iterable<string>, channelName: string, bound: string): string[] {
  const out: string[] = [];
  for (const key of keys) {
    const parsed = parseRawSessionKey(key);
    if (!parsed || parsed.channelName !== channelName) continue;
    if (isGroupSessionKey(key)) continue;
    if (matchesChannelBinding(channelName, parsed.chatId, bound)) out.push(key);
  }
  return out;
}

/** Extract the identifier from an iMessage chat GUID (e.g. "any;-;+15551234567" → "+15551234567") */
export function extractImessageIdentifier(chatGuid: string): string | null {
  const parts = chatGuid.split(";");
  if (parts.length >= 3) return parts.slice(2).join(";");
  return null;
}

/** Groups keep raw channel keys, never a dm:<identity> key, so their context stays isolated. */
export function isGroupSessionKey(key: string): boolean {
  const parsed = parseRawSessionKey(key);
  if (!parsed) return false;
  if (parsed.channelName === "telegram" && parsed.chatId.startsWith("-")) return true;
  if (parsed.channelName === "imessage" && isImessageGroupGuid(parsed.chatId)) return true;
  return false;
}
