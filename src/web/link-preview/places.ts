import { clean } from "./html-meta.js";

/**
 * What a map link says about its place in its own URL: a name, an address,
 * a coordinate. Any of them may be missing (a short link says nothing until
 * it is followed; a search says only what was searched for).
 */
export interface Place { name?: string; address?: string; lat?: number; lng?: number }

/**
 * maps.apple.com: `/place?name=…&address=…&coordinate=lat,lng` (2025 and
 * later), and the older `/?q=…&ll=lat,lng&address=…` (also `sll`, `center`,
 * `daddr` for a destination).
 */
export function applePlace(url: URL): Place {
  const get = (...keys: string[]) => keys.map((k) => url.searchParams.get(k)).find((v) => v !== null && v.trim() !== "") ?? undefined;
  const point = coordinate(get("coordinate", "ll", "center", "sll"));
  const address = clean(get("address", "daddr"));
  const name = clean(get("name", "q"));
  return withPoint({ name: name && !coordinate(name) ? name : undefined, address: address !== name ? address : undefined }, point);
}

/**
 * Google Maps: `/maps/place/<name>/@lat,lng,17z/data=…!3d<lat>!4d<lng>`,
 * `/maps/search/<query>/@…`, `/maps/@lat,lng,…`, `/maps?q=…` and the
 * consent page in front of any of them (`continue=`). A name written as
 * "Name, street, city" keeps the first part as its name, the rest as its
 * address.
 */
export function googlePlace(url: URL, depth = 0): Place {
  const next = url.hostname === "consent.google.com" ? url.searchParams.get("continue") : null;
  if (next && depth < 2) {
    try { return googlePlace(new URL(next), depth + 1); } catch { return {}; }
  }
  const path = safeDecode(url.pathname);
  const pin = /!3d(-?\d{1,3}(?:\.\d+)?)!4d(-?\d{1,3}(?:\.\d+)?)/.exec(path);
  const at = /\/@(-?\d{1,3}(?:\.\d+)?),(-?\d{1,3}(?:\.\d+)?)/.exec(path);
  const query = url.searchParams.get("q") ?? url.searchParams.get("query") ?? url.searchParams.get("daddr");
  const point = pin ? coordinate(`${pin[1]},${pin[2]}`) : coordinate(query ?? undefined) ?? (at ? coordinate(`${at[1]},${at[2]}`) : undefined);
  const named = /\/maps\/(?:place|search)\/([^/@]+)/.exec(path)?.[1] ?? (query && !coordinate(query) ? query : undefined);
  const text = clean(named?.replace(/\+/g, " "));
  if (!text) return withPoint({}, point);
  const comma = text.indexOf(",");
  // "1 Ferry Building, San Francisco" is an address with no name; a name has no leading number.
  if (comma > 0 && !/^\d/.test(text)) return withPoint({ name: text.slice(0, comma).trim(), address: text.slice(comma + 1).trim() || undefined }, point);
  return withPoint(/^\d/.test(text) && comma > 0 ? { address: text } : { name: text }, point);
}

function coordinate(value: string | undefined): { lat: number; lng: number } | undefined {
  const match = value && /^\s*(-?\d{1,3}(?:\.\d+)?)\s*,\s*(-?\d{1,3}(?:\.\d+)?)\s*$/.exec(value);
  if (!match) return undefined;
  const lat = Number(match[1]), lng = Number(match[2]);
  if (!(Math.abs(lat) <= 85 && Math.abs(lng) <= 180)) return undefined;
  return { lat, lng };
}

function withPoint(place: Place, point: { lat: number; lng: number } | undefined): Place {
  const out: Place = {};
  if (place.name) out.name = place.name;
  if (place.address) out.address = place.address;
  if (point) { out.lat = point.lat; out.lng = point.lng; }
  return out;
}

function safeDecode(text: string): string {
  try { return decodeURIComponent(text); } catch { return text; }
}
