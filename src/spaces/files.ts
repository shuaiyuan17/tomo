/**
 * A project's folder of files: `<workspace>/project-files/<id>/`. The
 * coordinator and the project's tasks read and write it, and the owner opens
 * what is in it from the project's page (web/data.ts, with the Shelf's
 * checks). Kept apart from memory, which a task does not write.
 *
 * No group reads or writes anything under `project-files/` (a permanent deny,
 * beside the Shelf's). Between projects it is a convention the prompts keep,
 * not a boundary: a project's sessions are not sandboxed.
 */
import { lstatSync, mkdirSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { log } from "../logger.js";
import { spaceIdFromSessionKey } from "../sessions/keys.js";

/** The folder of every project's files, in the workspace. */
export const PROJECT_FILES_DIR = "project-files";

/** Where the files of the project `spaceId` are, under the workspace: for a prompt, and for the page's reads. */
export function projectFilesPath(spaceId: string): string {
  return `${PROJECT_FILES_DIR}/${spaceId}`;
}

/** The files folder of the project a session key names (a space's key), in `workspaceDir`; undefined for any other key. */
export function projectFilesDirOf(workspaceDir: string, key: string): string | undefined {
  const id = spaceIdFromSessionKey(key);
  return id === undefined ? undefined : join(workspaceDir, projectFilesPath(id));
}

/**
 * Make the project's folder when it is not there (owner only, as the
 * workspace's other private folders). False when it is not a real directory
 * exactly there afterwards (a link in its place is left alone and not used).
 */
export function ensureProjectFiles(workspaceDir: string, spaceId: string): boolean {
  try {
    const dir = join(realpathSync.native(workspaceDir), projectFilesPath(spaceId));
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    return lstatSync(dir).isDirectory() && realpathSync.native(dir) === dir;
  } catch (err) {
    log.warn({ err, spaceId }, "Could not make the project's files folder");
    return false;
  }
}
