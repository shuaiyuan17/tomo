/**
 * What kind of card a link gets, from its URL alone: shared by the server
 * (which fetches what the card shows) and the page (which reserves the
 * card's room before anything has come back, so the chat does not jump).
 * Pure: no Node or DOM imports.
 */

export type AppleMusicLink =
  | { kind: "music"; type: "song"; storefront: string; id: string }
  | { kind: "music"; type: "album"; storefront: string; id: string }
  | { kind: "music"; type: "playlist"; storefront: string; id: string };
export interface PlaceLink { kind: "place"; provider: "apple" | "google" }
export type LinkKind = AppleMusicLink | PlaceLink | { kind: "page" };

/** The longest URL a card is made for. */
export const LINK_URL_MAX = 2048;

/** Google's own domains only: google.com, a country's google.<cc>, google.co.<cc> and google.com.<cc>. */
const GOOGLE_DOMAIN = "google\\.(?:com|[a-z]{2}|co\\.[a-z]{2}|com\\.[a-z]{2})";
const GOOGLE_HOST = new RegExp(`^(?:www\\.)?${GOOGLE_DOMAIN}$`);
const GOOGLE_MAPS_HOST = new RegExp(`^maps\\.${GOOGLE_DOMAIN}$`);

export function linkKind(raw: string): LinkKind | undefined {
  if (raw.length > LINK_URL_MAX) return undefined;
  let url: URL;
  try { url = new URL(raw); } catch { return undefined; }
  if (url.protocol !== "https:" && url.protocol !== "http:") return undefined;
  if (url.username || url.password || url.port) return undefined;
  const host = url.hostname.toLowerCase();
  if (host === "music.apple.com" || host === "geo.music.apple.com" || host === "itunes.apple.com") return appleMusic(url) ?? { kind: "page" };
  if (host === "maps.apple.com" || host === "maps.apple" || host === "collections.apple.com") return { kind: "place", provider: "apple" };
  if (host === "maps.app.goo.gl" || (host === "goo.gl" && url.pathname.startsWith("/maps/"))) return { kind: "place", provider: "google" };
  if (GOOGLE_MAPS_HOST.test(host) || (GOOGLE_HOST.test(host) && /^\/maps(?:\/|$)/.test(url.pathname))) return { kind: "place", provider: "google" };
  return { kind: "page" };
}

function appleMusic(url: URL): AppleMusicLink | undefined {
  // /us/album/<slug>/<id>?i=<track>, /us/album/<id>, /us/song/<slug>/<id>, /us/playlist/<slug>/pl.<id>
  const parts = url.pathname.split("/").filter(Boolean);
  const storefront = /^[a-z]{2}$/i.test(parts[0] ?? "") ? parts.shift()!.toLowerCase() : "us";
  const [type, ...rest] = parts;
  const last = rest.at(-1) ?? "";
  if (type === "album") {
    const album = /^(?:id)?(\d{1,15})$/.exec(last)?.[1];
    if (!album) return undefined;
    const track = url.searchParams.get("i");
    if (track && /^\d{1,15}$/.test(track)) return { kind: "music", type: "song", storefront, id: track };
    return { kind: "music", type: "album", storefront, id: album };
  }
  if (type === "song") {
    const song = /^(?:id)?(\d{1,15})$/.exec(last)?.[1];
    return song ? { kind: "music", type: "song", storefront, id: song } : undefined;
  }
  if (type === "playlist" && /^pl\.[\w-]{1,64}$/.test(last)) return { kind: "music", type: "playlist", storefront, id: last };
  return undefined;
}
