import { dmSessionKeyForIdentity, isDmSessionKey, isTaskSessionKey } from "../sessions/keys.js";
import { isOwnerHandle, ownerSessionKey, type OwnerConfig } from "../owner.js";

/**
 * Pure helpers for `send_message` target resolution: no I/O, config or channel
 * imports, so tests can load them without the agent's startup graph.
 */

export interface NormalizedSendTarget {
  sessionKey: string;
  identityName?: string;
  /** Set when a raw `<channel>:<chatId>` target was canonicalized to a dm:
   *  key: the caller named a channel, so delivery stays pinned there while the
   *  record belongs to the dm session. */
  rawReplyTarget?: { channelName: string; chatId: string };
}

/**
 * - A bare name (no colon): the owner's `name` or `displayName`
 *   (case-insensitive), or the literal `"owner"`, gives the owner's dm key, the
 *   one the inbound path builds. Any other name gives `null`.
 * - `dm:<name>`: the name part is lowercased, so `dm:Alex` lands on the same
 *   `dm:alex` session as the inbound path instead of a differently cased shadow.
 * - `<channel>:<chatId>`: one of the owner's DM handles becomes the owner's
 *   `dm:` key, where that chat's inbound traffic lives; recording under the raw
 *   key would split the history across two transcripts and hide the message
 *   from `recall_conversation`. Other raw keys (groups, other chats) pass
 *   through unchanged.
 * - `task:<id>`: `null`. A sub-session has no chat; the owner reaches one
 *   through the task tools.
 */
export function normalizeSendTarget(
  target: string,
  owner: OwnerConfig | undefined,
): NormalizedSendTarget | null {
  if (!target.includes(":")) {
    const wanted = target.trim().toLowerCase();
    if (!owner) return null;
    const names = [owner.name, owner.displayName, "owner"].filter((n): n is string => typeof n === "string");
    if (!names.some((n) => n.toLowerCase() === wanted)) return null;
    return { sessionKey: ownerSessionKey(owner), identityName: owner.name };
  }
  if (isDmSessionKey(target)) {
    return { sessionKey: dmSessionKeyForIdentity(target.slice(3)) };
  }
  if (isTaskSessionKey(target)) return null;

  const sep = target.indexOf(":");
  const channelName = target.slice(0, sep);
  const chatId = target.slice(sep + 1);
  if (owner && isOwnerHandle(owner, channelName, chatId)) {
    return {
      sessionKey: ownerSessionKey(owner),
      identityName: owner.name,
      rawReplyTarget: { channelName, chatId },
    };
  }

  return { sessionKey: target };
}
