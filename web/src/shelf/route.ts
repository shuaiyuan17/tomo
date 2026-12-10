import { useEffect, useState } from "react";

/** Where on the Shelf: the list (`#shelf`, name null) or one item (`#shelf/<name>`); null elsewhere. */
export type ShelfRoute = { name: string | null };

export function shelfRouteOf(hash: string): ShelfRoute | null {
  if (hash === "#shelf" || hash === "#shelf/") return { name: null };
  if (!hash.startsWith("#shelf/")) return null;
  // A name that cannot be decoded (a lone surrogate, a bad escape) is the list.
  try { return { name: decodeURIComponent(hash.slice("#shelf/".length)) || null }; } catch { return { name: null }; }
}

export function shelfHash(name?: string | null): string {
  return name ? `#shelf/${encodeURIComponent(name)}` : "#shelf";
}

/** The Shelf route, following the address (linkable; the back button leaves an item). */
export function useShelfRoute(): ShelfRoute | null {
  const [route, setRoute] = useState(() => shelfRouteOf(window.location.hash));
  useEffect(() => {
    const update = () => setRoute(shelfRouteOf(window.location.hash));
    window.addEventListener("hashchange", update);
    return () => window.removeEventListener("hashchange", update);
  }, []);
  return route;
}
