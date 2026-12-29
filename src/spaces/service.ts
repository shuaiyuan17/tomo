import { spaceSessionKey } from "../sessions/keys.js";
import type { WebSpaceAccess } from "../channels/web.js";
import { instructionsRevision, SpaceError, type SpaceStore } from "./store.js";

export interface SpaceServiceDeps {
  store: SpaceStore;
  /** Close the key's live session at its next idle boundary (never mid-turn); the next one resumes the conversation. */
  retireSession(key: string): void;
  /** Drop what config.json holds for the key (its own model and effort). */
  forgetSettings(key: string): void;
}

/**
 * The owner's spaces for the web. A space's prompt is sent afresh on every
 * session it starts (`snapshot: false`, sdk-options.ts), so new instructions
 * need only the file and the live session's retirement: the conversation goes
 * on, its next turn on the new prompt. A delete is a mark in the index
 * (`SpaceStore.remove`); its files stay where they are, and only its entries in
 * config.json go.
 */
export function spaceService(deps: SpaceServiceDeps): WebSpaceAccess {
  const { store } = deps;
  return {
    list: () => store.list(),
    create: (title, icon, coordinator) => store.create(title, icon, "", coordinator === true),
    update: (id, change) => store.update(id, change),
    instructions: (id) => {
      if (!store.get(id)) throw new SpaceError("space_not_found");
      const text = store.readInstructions(id);
      return { text, rev: instructionsRevision(text) };
    },
    saveInstructions: (id, text, rev) => {
      const saved = store.writeInstructions(id, text, rev);
      deps.retireSession(spaceSessionKey(id));
      return { text, rev: saved };
    },
    remove: (id) => {
      const space = store.remove(id);
      deps.retireSession(spaceSessionKey(id));
      deps.forgetSettings(spaceSessionKey(id));
      return space;
    },
  };
}
