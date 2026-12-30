import { config } from "../config.js";
import { log } from "../logger.js";
import { spaceIdFromSessionKey } from "../sessions/keys.js";
import { SpaceStore } from "./store.js";

/**
 * Is `key` a project: a space made with a coordinator (`Space.coordinator`)?
 * The one judge of it. Every place that gives a space more than a sandbox's
 * memory tools asks here and nowhere else, so they cannot disagree. Anything
 * short of a readable store saying so is a sandbox: not a space key, a space
 * that is deleted or unknown, a store that cannot be read.
 */
export function isProjectSessionKey(key: string, store?: Pick<SpaceStore, "get">): boolean {
  const id = spaceIdFromSessionKey(key);
  if (id === undefined) return false;
  try {
    return (store ?? new SpaceStore(config.tomoHome)).get(id)?.coordinator === true;
  } catch (err) {
    log.warn({ err, sessionKey: key }, "Could not read the spaces; this one is treated as a sandbox");
    return false;
  }
}
