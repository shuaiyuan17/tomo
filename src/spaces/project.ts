import { config } from "../config.js";
import { log } from "../logger.js";
import { spaceIdFromSessionKey } from "../sessions/keys.js";
import { SpaceStore, type Space } from "./store.js";

/**
 * Is `key` a project: a space made with a coordinator (`Space.coordinator`)?
 * The one judge of it. Every place that gives a space more than a sandbox's
 * memory tools asks here and nowhere else, so they cannot disagree. Anything
 * short of a readable store saying so is a sandbox: not a space key, a space
 * that is deleted or unknown, a store that cannot be read.
 */
export function isProjectSessionKey(key: string, store?: Pick<SpaceStore, "get">): boolean {
  return projectOf(key, store) !== undefined;
}

/** The project `key` names (for its title), by the judgement above: undefined is "a sandbox, or nothing". */
export function projectOf(key: string, store?: Pick<SpaceStore, "get">): Space | undefined {
  const id = spaceIdFromSessionKey(key);
  if (id === undefined) return undefined;
  try {
    const space = (store ?? new SpaceStore(config.tomoHome)).get(id);
    return space?.coordinator === true ? space : undefined;
  } catch (err) {
    log.warn({ err, sessionKey: key }, "Could not read the spaces; this one is treated as a sandbox");
    return undefined;
  }
}
