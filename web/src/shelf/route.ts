import { useEffect, useState } from "react";

/**
 * Where on the Shelf: the top list (`#shelf`), a folder's list
 * (`#shelf/<folder>/`), or one item, at the top (`#shelf/<name>`) or in a
 * folder (`#shelf/<folder>/<name>`); null elsewhere. Each part is encoded on
 * its own, so the one raw `/` is the separator (a shelf name never holds a
 * `/`). Folders are one level deep (src/shelf/files.ts).
 */
export type ShelfRoute = { folder: string | null; name: string | null };

export function shelfRouteOf(hash: string): ShelfRoute | null {
  if (hash === "#shelf" || hash === "#shelf/") return { folder: null, name: null };
  if (!hash.startsWith("#shelf/")) return null;
  const parts = hash.slice("#shelf/".length).split("/");
  // Anything that cannot be decoded (a lone surrogate, a bad escape) or is deeper than a folder is the top list.
  try {
    const decoded = parts.map((part) => decodeURIComponent(part));
    if (decoded.length === 1) return { folder: null, name: decoded[0] || null };
    if (decoded.length === 2 && decoded[0]) return { folder: decoded[0], name: decoded[1] || null };
  } catch { /* the top list */ }
  return { folder: null, name: null };
}

export function shelfHash(name?: string | null, folder?: string | null): string {
  if (folder) return `#shelf/${encodeURIComponent(folder)}/${name ? encodeURIComponent(name) : ""}`;
  return name ? `#shelf/${encodeURIComponent(name)}` : "#shelf";
}

/** An item's path, as the file routes take it (src/shelf/files.ts shelfPath). */
export function shelfPath(item: { name: string; folder?: string }): string {
  return item.folder ? `${item.folder}/${item.name}` : item.name;
}

/** The Shelf route, following the address (linkable; the back button leaves an item, then a folder). */
export function useShelfRoute(): ShelfRoute | null {
  const [route, setRoute] = useState(() => shelfRouteOf(window.location.hash));
  useEffect(() => {
    const update = () => setRoute((current) => {
      const next = shelfRouteOf(window.location.hash);
      return current && next && current.folder === next.folder && current.name === next.name ? current : next;
    });
    window.addEventListener("hashchange", update);
    return () => window.removeEventListener("hashchange", update);
  }, []);
  return route;
}
