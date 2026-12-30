/**
 * A project's folder of files (src/spaces/files.ts) as its page reads it:
 * found from the page's session id, and only for a project. Read with the
 * Shelf's checks, by the routes that serve the Shelf (api/shelf.ts).
 */
import { spaceSessionKey } from "../sessions/keys.js";
import { projectFilesPath } from "../spaces/files.js";
import { isProjectSessionKey } from "../spaces/project.js";
import { SpaceStore } from "../spaces/store.js";
import { readShelf, ShelfUnreadableError } from "../shelf/files.js";
import { webSessionId } from "./owner.js";
import { WebError, type WebShelfFolder, type WebShelfItem } from "./protocol.js";

/**
 * A project's folder of files (GET /api/v1/spaces/<id>/files), listed as the Shelf is. `path`: where it is in the workspace.
 * `bytes`: the size of the files listed. Each opens from /api/v1/spaces/<id>/files/file, /pdf and /video (`?name=`), as a Shelf file does from /api/v1/shelf/….
 */
export interface WebProjectFiles { path: string; items: WebShelfItem[]; folders: WebShelfFolder[]; truncated?: true; bytes: number }

const notFound = () => new WebError(404, "project_files_not_found");

/**
 * Where the files of the project whose page is `sessionId` are, relative to
 * the workspace. Every other answer is the same 404: no such space, a space
 * that is no project (isProjectSessionKey, the one judge), a deleted one, a
 * store that cannot be read.
 */
export function projectFilesAt(tomoHome: string | undefined, sessionId: string): string {
  if (!tomoHome) throw notFound();
  let found: string | undefined;
  try {
    const store = new SpaceStore(tomoHome);
    const space = store.list().find((s) => webSessionId(spaceSessionKey(s.id)) === sessionId);
    if (space && isProjectSessionKey(spaceSessionKey(space.id), store)) found = projectFilesPath(space.id);
  } catch { /* unreadable: no project */ }
  if (found === undefined) throw notFound();
  return found;
}

/** The folder's files, its top level and one level of folders, as the Shelf lists its own; none when the folder is not made yet. */
export async function listProjectFiles(workspaceDir: string | undefined, at: string): Promise<WebProjectFiles> {
  if (!workspaceDir) throw new WebError(503, "project_files_unreadable");
  try {
    const listing = await readShelf(workspaceDir, { at });
    const bytes = [...listing.items, ...listing.folders.flatMap((f) => f.items)].reduce((sum, item) => sum + item.size, 0);
    return { path: at, ...listing, bytes };
  } catch (error) {
    if (error instanceof ShelfUnreadableError) throw new WebError(503, "project_files_unreadable");
    throw error;
  }
}
