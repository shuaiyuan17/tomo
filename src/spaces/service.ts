import { log } from "../logger.js";
import { spaceIdFromSessionKey, spaceSessionKey } from "../sessions/keys.js";
import type { WebSpaceAccess } from "../channels/web.js";
import { instructionsRevision, SpaceError, type SpaceStore } from "./store.js";

export interface SpaceServiceDeps {
  store: SpaceStore;
  /** Close the key's live session at its next idle boundary (never mid-turn); the next one resumes the conversation. */
  retireSession(key: string): void;
  /** End the key's running turn now and close its session: nothing more is to run there. */
  stopSession(key: string): void;
  /** Drop what config.json holds for the key (its own model and effort). */
  forgetSettings(key: string): void;
  /** The key's tasks that have not ended, and its ended ones that still ask the owner something. Throws when they cannot be read. */
  tasksHeld(key: string): { open: number; needsOwner: number };
  /** Remove every schedule that runs in the key's conversation. */
  removeSchedules(key: string): void;
}

/**
 * At start: the schedules of spaces that are gone. A delete removes them, but
 * one that failed part-way left jobs that fire into a conversation which
 * refuses them, for good. Only for a space the index holds as deleted: one it
 * cannot read, or does not know, keeps its schedules. Never throws.
 */
export function removeSchedulesOfDeletedSpaces(deps: { store: Pick<SpaceStore, "wasDeleted">; scheduledKeys(): string[]; removeSchedules(key: string): void }): void {
  try {
    for (const key of deps.scheduledKeys()) {
      const id = spaceIdFromSessionKey(key);
      if (id === undefined || !deps.store.wasDeleted(id)) continue;
      deps.removeSchedules(key);
      log.info({ key }, "Removed the schedules of a deleted space");
    }
  } catch (err) {
    log.warn({ err }, "Could not look for schedules of deleted spaces");
  }
}

/**
 * The owner's spaces for the web. A space's prompt is sent afresh on every
 * session it starts (`snapshot: false`, sdk-options.ts), so new instructions
 * need only the file and the live session's retirement: the conversation goes
 * on, its next turn on the new prompt. A delete is a mark in the index
 * (`SpaceStore.remove`); its files stay where they are, and only its entries in
 * config.json and its schedules go. A project with tasks still open, or still
 * asking the owner something, is not deleted: they would report to nobody.
 */
export function spaceService(deps: SpaceServiceDeps): WebSpaceAccess {
  const { store } = deps;
  return {
    list: () => store.list(),
    create: (title, icon, coordinator, instructions = "") => store.create(title, icon, instructions, coordinator === true),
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
      const key = spaceSessionKey(id);
      if (!store.get(id)) throw new SpaceError("space_not_found");
      let held: ReturnType<SpaceServiceDeps["tasksHeld"]>;
      // Tasks that cannot be counted may be there: refused, to be tried again.
      try { held = deps.tasksHeld(key); } catch (err) {
        log.warn({ err, id }, "Could not read the tasks of a space being deleted");
        throw new SpaceError("space_store_unreadable");
      }
      if (held.open + held.needsOwner > 0) throw new SpaceError("space_has_tasks", { open: String(held.open), needsOwner: String(held.needsOwner) });
      const space = store.remove(id);
      // A project's turn has a shell: the owner deleting it means stop, not at the turn's end. A sandbox's turn can only finish its reply.
      if (space.coordinator === true) deps.stopSession(key);
      else deps.retireSession(key);
      deps.forgetSettings(key);
      // The space is gone either way; a schedule left behind runs into a conversation that refuses it.
      try { deps.removeSchedules(key); } catch (err) { log.warn({ err, id }, "Could not remove a deleted space's schedules"); }
      return space;
    },
  };
}
