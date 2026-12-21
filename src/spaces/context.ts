import { spaceIdFromSessionKey } from "../sessions/keys.js";
import { buildSpacePrompt } from "./prompt.js";
import type { SpaceStore } from "./store.js";

/**
 * A space's prompt as its session is built, read then (a change of
 * instructions starts a new conversation, `SpaceService`). A space that is
 * gone gets the empty frame, never the owner's prompt; an unreadable store
 * throws, so the turn fails rather than run without its instructions.
 */
export function spaceContextFor(store: SpaceStore, key: string): { staticPrompt: string } | undefined {
  const id = spaceIdFromSessionKey(key);
  if (id === undefined) return undefined;
  return { staticPrompt: buildSpacePrompt(store.get(id) ? store.readInstructions(id) : "") };
}
