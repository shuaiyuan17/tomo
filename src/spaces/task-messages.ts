import { isSpaceSessionKey } from "../sessions/keys.js";
import { ownerSaidSince } from "../sessions/owner-said.js";
import type { SessionStore } from "../sessions/store.js";

export interface ProjectMessage {
  id: number;
  coordinator?: true;
  text: string;
  /** Present when the transcript includes material the owner did not type. */
  ownerText?: string;
  pickedFor?: string;
}

/**
 * Resolve against the calling project's transcript, including archived months.
 * Never substitute a nearby message for a missing id or pass a partial selection.
 * Reading single seqs keeps a distant reference from loading the intervening chat.
 */
export function projectMessages(
  read: SessionStore["readTranscriptRange"], key: string, ids: readonly number[], allowCoordinator = false,
): ProjectMessage[] | undefined {
  if (!isSpaceSessionKey(key)) return undefined;
  const result: ProjectMessage[] = [];
  for (const id of ids) {
    if (!Number.isSafeInteger(id) || id < 1) return undefined;
    const { complete, records } = read(key, id, id, 2);
    const m = records[0];
    if (!complete || records.length !== 1 || !m || m.seq !== id || m.fromMain || m.fromProject) return undefined;
    if (allowCoordinator && m.role === "assistant" && !m.groupOrigin) {
      result.push({ id, text: m.content.replace(/^\[proactive\] /, ""), coordinator: true });
      continue;
    }
    const owner = ownerSaidSince([m], id)[0];
    if (!owner) return undefined;
    result.push({
      id, text: m.content,
      ...(owner.text !== m.content || owner.pickedFor !== undefined ? { ownerText: owner.text } : {}),
      ...(owner.pickedFor !== undefined ? { pickedFor: owner.pickedFor } : {}),
    });
  }
  return result;
}
