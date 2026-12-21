import { existsSync, lstatSync, mkdirSync, renameSync } from "node:fs";
import { join } from "node:path";
import { log } from "../logger.js";
import { spaceSessionKey } from "../sessions/keys.js";
import { PRIVATE_MEMORY_SUBDIR } from "../workspace/private-memory.js";
import { spaceMemoryDir } from "../workspace/memory-index.js";
import type { WebSpaceAccess } from "../channels/web.js";
import { isSpaceInstructionsNote, spaceInstructionsNote } from "./prompt.js";
import { ARCHIVE_DIR, instructionsRevision, SpaceError, spacesDir, type SpaceStore } from "./store.js";

/** Where a deleted space's memory goes: under private/, so it stays as closed to groups as it was. */
const ARCHIVED_SPACES_MEMORY_DIR = `${PRIVATE_MEMORY_SUBDIR}/archive/spaces`;

export interface SpaceServiceDeps {
  store: SpaceStore;
  tomoHome: string;
  workspaceDir: string;
  /** Queue a durable note for the key's next turn, in place of any matching one still queued. */
  replaceNote(key: string, note: string, replaces: (note: string) => boolean): boolean;
  /** End the key's conversation for good: close its live session and unlink it. */
  endConversation(key: string): void;
  /** Move the key's transcript files into a folder (SessionStore.archiveTranscripts). */
  archiveTranscripts(key: string, destDir: string): string[];
}

/**
 * The owner's spaces for the web. A change of instructions keeps the
 * conversation: the SDK resends a conversation's first system prompt on
 * every resume, so the new text goes to its next turn as a durable note
 * (redelivered until a turn completes with it); a new conversation is built
 * on the file as it then is.
 */
export function spaceService(deps: SpaceServiceDeps): WebSpaceAccess {
  const { store } = deps;
  return {
    list: () => store.list(),
    create: (title, icon) => store.create(title, icon),
    update: (id, change) => store.update(id, change),
    instructions: (id) => {
      if (!store.get(id)) throw new SpaceError("space_not_found");
      const text = store.readInstructions(id);
      return { text, rev: instructionsRevision(text) };
    },
    saveInstructions: (id, text, rev) => {
      const saved = store.writeInstructions(id, text, rev);
      const key = spaceSessionKey(id);
      if (!deps.replaceNote(key, spaceInstructionsNote(text), isSpaceInstructionsNote)) {
        log.warn({ key }, "Could not queue the space's new instructions for its conversation; they reach it when a new one begins");
      }
      return { text, rev: saved };
    },
    remove: (id) => {
      const { space, name } = store.remove(id);
      const key = spaceSessionKey(id);
      const archiveDir = join(spacesDir(deps.tomoHome), ARCHIVE_DIR, name);
      // Off the list first, so nothing more is written to it; what follows only moves files.
      try { deps.endConversation(key); } catch (err) { log.warn({ err, key }, "Could not end the deleted space's conversation"); }
      try { deps.archiveTranscripts(key, join(archiveDir, "transcript")); } catch (err) { log.warn({ err, key }, "Could not move the deleted space's transcript to its archive; it stays in the sessions folder"); }
      try { archiveMemory(deps.workspaceDir, id, name); } catch (err) { log.warn({ err, key }, "Could not move the deleted space's memory to the archive; it stays where it was"); }
      return space;
    },
  };
}

/** memory/private/spaces/<id>/ to memory/private/archive/spaces/<name>/. A link is left where it is. */
function archiveMemory(workspaceDir: string, id: string, name: string): void {
  const memory = join(workspaceDir, "memory");
  const from = join(memory, spaceMemoryDir(id));
  let st;
  try { st = lstatSync(from); } catch { return; }
  if (!st.isDirectory()) return;
  const parent = join(memory, ARCHIVED_SPACES_MEMORY_DIR);
  mkdirSync(parent, { recursive: true, mode: 0o700 });
  const to = join(parent, name);
  if (existsSync(to)) throw new Error(`${to} already exists`);
  renameSync(from, to);
}
