import { config } from "../config.js";
import { loadPeople, renderParticipantLabels } from "../people.js";
import { groupStrictDelivery } from "../permissions/group-policy.js";
import { isGroupSessionKey, parseRawSessionKey } from "../sessions/keys.js";
import type { SessionEntry } from "../sessions/types.js";
import type { SessionContext } from "./sdk-options.js";

export interface GroupPromptContextDeps {
  entry(key: string): Pick<SessionEntry, "chatTitle" | "participants" | "participantIds"> | undefined;
  isPassiveListenGroup(channelName: string, chatId: string): boolean;
}

/** Group metadata for the system prompt; undefined for a non-group session. */
export function groupPromptContext(sessionKey: string, deps: GroupPromptContextDeps): SessionContext["group"] {
  if (!isGroupSessionKey(sessionKey)) return undefined;
  const parsed = parseRawSessionKey(sessionKey);
  const entry = deps.entry(sessionKey);
  const participants = parsed && entry?.participants && entry.participants.length > 0
    ? renderParticipantLabels({ channelName: parsed.channelName, participants: entry.participants, participantIds: entry.participantIds, people: loadPeople({ includePrivate: false }) })
    : undefined;
  return {
    ...(entry?.chatTitle ? { chatTitle: entry.chatTitle } : {}),
    ...(participants && participants.length > 0 ? { participants } : {}),
    isPassive: parsed ? deps.isPassiveListenGroup(parsed.channelName, parsed.chatId) : false,
    ...(groupStrictDelivery(sessionKey, config) ? { strictDelivery: true } : {}),
  };
}
