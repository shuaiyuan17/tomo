/**
 * Where "Chat about this" goes for a Shelf file: the project it was made in
 * (`WebShelfItem.madeIn`, a session id of the catalog), absent for the owner's
 * own conversation and whenever nothing says otherwise: no record, a record
 * that cannot be read, a space since deleted.
 *
 * A file with no record (made before they were kept, or while several
 * conversations worked at once) in a folder named exactly as one project is
 * goes to that project: its prompt has it put its files there.
 */
import { lstatSync } from "node:fs";
import { join } from "node:path";
import { spaceSessionKey } from "../sessions/keys.js";
import { shelfDirectory, type ShelfListing } from "../shelf/files.js";
import { identityOf, originFinder, readShelfOrigins } from "../shelf/origins.js";
import type { Space } from "../spaces/store.js";
import { webSessionId } from "./owner.js";
import type { WebShelfFolder, WebShelfItem } from "./protocol.js";

export function withOrigins(workspaceDir: string, listing: ShelfListing, spaces: readonly Space[] | null): { items: WebShelfItem[]; folders: WebShelfFolder[] } {
  const projects = (spaces ?? []).filter((space) => space.coordinator === true);
  if (!projects.length) return listing;
  let dir: string | null;
  try { dir = shelfDirectory(workspaceDir); } catch { dir = null; }
  if (!dir) return listing;
  const at = dir;
  const find = originFinder(readShelfOrigins(workspaceDir).origins);
  const known = new Set(projects.map((project) => project.id));
  const place = (item: ShelfListing["items"][number]): WebShelfItem => {
    let space: string | undefined;
    try {
      const origin = find(identityOf(lstatSync(join(at, item.folder ?? "", item.name))));
      if (origin) space = origin.space;
      else if (item.folder !== undefined) {
        const named = projects.filter((project) => project.title === item.folder);
        if (named.length === 1) space = named[0]!.id;
      }
    } catch { /* gone since the listing */ }
    return space !== undefined && known.has(space) ? { ...item, madeIn: webSessionId(spaceSessionKey(space)) } : item;
  };
  return { items: listing.items.map(place), folders: listing.folders.map((folder) => ({ ...folder, items: folder.items.map(place) })) };
}
