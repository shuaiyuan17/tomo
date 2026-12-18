import { createHash } from "node:crypto";
import { linkKind, LINK_URL_MAX, type AppleMusicLink } from "../link-kind.js";
import type { WebLinkPreview } from "../protocol.js";
import { clean, decodeHtml, headEnded, readPageMeta, type PageMeta } from "./html-meta.js";
import { acceptAudio, acceptImage, AUDIO_MAX_BYTES, checkedAudio, checkedImage, IMAGE_MAX_BYTES } from "./media.js";
import { applePlace, googlePlace, type Place } from "./places.js";
import { LinkFetchError, safeFetch, type SafeFetchOptions, type SafeFetchResult } from "./safe-fetch.js";

/**
 * Link cards, server side: what a link's card shows, fetched once and kept,
 * and the pictures and sounds it names, served from here so the browser never
 * connects to the site. The server's own fetch does: a site learns this
 * machine's address, and roughly when a card for its link was first shown.
 *
 * Every fetch goes through safeFetch (safe-fetch.ts). A failure of any kind
 * is an answer like any other, "nothing to show", kept for a while like a
 * success, so a dead link is not fetched again on every render.
 */

/** A page's head is read to here at most. */
export const PAGE_MAX_BYTES = 512 * 1024;
const JSON_MAX_BYTES = 256 * 1024;
const PREVIEW_TTL_MS = 24 * 3_600_000;
const FAILURE_TTL_MS = 10 * 60_000;
const TRANSIENT_TTL_MS = 30_000;
const PREVIEWS_KEPT = 500;
const ASSETS_NAMED = 2_000;
/** Bytes of pictures and sounds kept in memory, together. */
const ASSET_CACHE_BYTES = 48 * 1024 * 1024;
const ASSET_TTL_MS = 24 * 3_600_000;
/** OpenStreetMap's tile policy: keep a tile at least seven days. */
const TILE_TTL_MS = 7 * 24 * 3_600_000;
/** Fetches at once, and how many may wait for one. */
const CONCURRENT = 4;
const QUEUE_MAX = 64;

export const TILE_ZOOM_MIN = 2;
export const TILE_ZOOM_MAX = 18;

type Fetch = (url: string, options: SafeFetchOptions) => Promise<SafeFetchResult>;
export interface LinkPreviewOptions {
  userAgent: string;
  /** Tests: the fetcher (default safeFetch) and the clock. */
  fetch?: Fetch;
  now?: () => number;
}

interface Asset { url: string; kind: "image" | "audio" | "tile" }
export interface ServedAsset { type: string; bytes: Buffer }

export class LinkPreviews {
  private readonly previews = new Map<string, { until: number; value: WebLinkPreview | null }>();
  private readonly pending = new Map<string, Promise<WebLinkPreview | null>>();
  private readonly named = new Map<string, Asset>();
  private readonly bytes = new ByteCache(ASSET_CACHE_BYTES);
  private readonly pendingAssets = new Map<string, Promise<ServedAsset | undefined>>();
  private running = 0;
  private readonly waiting: Array<() => void> = [];
  private readonly fetcher: Fetch;
  private readonly now: () => number;

  constructor(private readonly options: LinkPreviewOptions) {
    this.fetcher = options.fetch ?? safeFetch;
    this.now = options.now ?? Date.now;
  }

  /** The card for `url`, or null: nothing to show (not a link that gets one, or it could not be read). */
  async preview(url: string): Promise<WebLinkPreview | null> {
    if (url.length > LINK_URL_MAX || !linkKind(url)) return null;
    const kept = this.previews.get(url);
    if (kept && this.now() < kept.until) {
      this.previews.delete(url); this.previews.set(url, kept);
      return kept.value;
    }
    const running = this.pending.get(url);
    if (running) return running;
    const work = this.build(url).then((value) => ({ value, ttl: value ? PREVIEW_TTL_MS : FAILURE_TTL_MS }), (error: unknown) => ({
      value: null,
      // A link that answered wrongly is kept a while; a busy moment (a full queue, a timeout, the network) only briefly.
      ttl: error instanceof LinkFetchError && !["network", "timeout"].includes(error.code) ? FAILURE_TTL_MS : TRANSIENT_TTL_MS,
    })).then(({ value, ttl }) => {
      this.previews.set(url, { until: this.now() + ttl, value });
      while (this.previews.size > PREVIEWS_KEPT) this.previews.delete(this.previews.keys().next().value!);
      return value;
    }).finally(() => this.pending.delete(url));
    this.pending.set(url, work);
    return work;
  }

  /** A picture or sound a card named, by its id; undefined when it is not one, or cannot be had. */
  async asset(id: string): Promise<ServedAsset | undefined> {
    const asset = this.named.get(id);
    if (!asset) return undefined;
    return this.load(id, asset, ASSET_TTL_MS);
  }

  /** One OpenStreetMap tile, for a card's map. */
  async tile(z: number, x: number, y: number): Promise<ServedAsset | undefined> {
    if (!Number.isInteger(z) || z < TILE_ZOOM_MIN || z > TILE_ZOOM_MAX) return undefined;
    const side = 2 ** z;
    if (!Number.isInteger(x) || !Number.isInteger(y) || x < 0 || y < 0 || x >= side || y >= side) return undefined;
    const url = `https://tile.openstreetmap.org/${z}/${x}/${y}.png`;
    return this.load(`tile:${z}/${x}/${y}`, { url, kind: "tile" }, TILE_TTL_MS);
  }

  private async load(key: string, asset: Asset, ttl: number): Promise<ServedAsset | undefined> {
    const kept = this.bytes.get(key, this.now() - ttl);
    if (kept) return kept;
    const running = this.pendingAssets.get(key);
    if (running) return running;
    const work = this.fetchAsset(asset).catch(() => undefined).then((value) => {
      if (value) this.bytes.set(key, value, this.now());
      return value;
    }).finally(() => this.pendingAssets.delete(key));
    this.pendingAssets.set(key, work);
    return work;
  }

  private async fetchAsset(asset: Asset): Promise<ServedAsset | undefined> {
    if (asset.kind === "audio") {
      const got = await this.get(asset.url, { accept: acceptAudio, maxBytes: AUDIO_MAX_BYTES });
      const type = checkedAudio(got.body);
      return type ? { type, bytes: got.body } : undefined;
    }
    const got = await this.get(asset.url, { accept: acceptImage, maxBytes: IMAGE_MAX_BYTES });
    const type = checkedImage(got.body);
    return type ? { type, bytes: got.body } : undefined;
  }

  /**
   * The route for a picture or sound, named so the page can ask for it (and only for what a card
   * named). ASSETS_NAMED is over twice PREVIEWS_KEPT: a kept card's names outlast it.
   */
  private name(url: string | undefined, kind: "image" | "audio"): string | undefined {
    if (!url) return undefined;
    const id = createHash("sha256").update(`${kind}\n${url}`).digest("hex").slice(0, 32);
    this.named.delete(id);
    this.named.set(id, { url, kind });
    while (this.named.size > ASSETS_NAMED) this.named.delete(this.named.keys().next().value!);
    return `/api/v1/link-assets/${id}`;
  }

  private async build(url: string): Promise<WebLinkPreview | null> {
    const kind = linkKind(url);
    if (!kind) return null;
    if (kind.kind === "music") return this.music(url, kind);
    if (kind.kind === "place") return this.place(url, kind.provider);
    const page = await this.page(url);
    if (!page.meta.title) return null;
    return dropEmpty({ kind: "page", url, title: page.meta.title, description: page.meta.description,
      site: hostOf(url), image: this.name(page.meta.image, "image") });
  }

  private async music(url: string, link: AppleMusicLink): Promise<WebLinkPreview | null> {
    if (link.type === "playlist") {
      const { meta } = await this.page(url);
      if (!meta.title) return null;
      return dropEmpty({ kind: "music", type: "playlist", url, title: meta.title.replace(/\s+(?:on|en|auf|su|в|op)\s+Apple Music$/i, "").replace(/\s*-\s*Apple Music$/i, ""),
        artist: playlistCurator(meta), image: this.name(meta.image, "image") });
    }
    const lookup = `https://itunes.apple.com/lookup?id=${encodeURIComponent(link.id)}&country=${encodeURIComponent(link.storefront)}`;
    const got = await this.get(lookup, { accept: (t) => t === "application/json" || t === "text/javascript", maxBytes: JSON_MAX_BYTES });
    const item = (JSON.parse(got.body.toString("utf8")) as { results?: Array<Record<string, unknown>> }).results?.[0];
    if (!item) return null;
    const text = (key: string) => typeof item[key] === "string" ? clean(item[key]) : undefined;
    const number = (key: string) => typeof item[key] === "number" && Number.isFinite(item[key]) ? item[key] : undefined;
    const artwork = text("artworkUrl100") ?? text("artworkUrl60");
    const year = Number(text("releaseDate")?.slice(0, 4)) || undefined;
    const image = this.name(artwork && https(artwork.replace(/\/\d+x\d+bb\.(jpg|png)$/, "/300x300bb.$1")), "image");
    if (link.type === "song") {
      const title = text("trackName");
      if (!title || item.kind !== "song") return null;
      return dropEmpty({ kind: "music", type: "song", url, title, artist: text("artistName"), album: text("collectionName"), year,
        durationMs: number("trackTimeMillis"), image, audio: this.name(https(text("previewUrl")), "audio") });
    }
    const title = text("collectionName");
    if (!title) return null;
    return dropEmpty({ kind: "music", type: "album", url, title, artist: text("artistName"), year, trackCount: number("trackCount"), image });
  }

  private async place(url: string, provider: "apple" | "google"): Promise<WebLinkPreview | null> {
    const parse = provider === "apple" ? applePlace : googlePlace;
    let place: Place = parse(new URL(url));
    // A link that names its place and its point is read as it is: nothing is fetched. A short
    // link, or one that lacks either, is followed: where it ends (and, for Apple, the page's title) says the rest.
    if (place.name === undefined || place.lat === undefined) {
      try {
        const page = await this.page(url);
        const final = parse(new URL(page.url));
        const title = provider === "apple" ? page.meta.title : undefined;
        place = { name: place.name ?? final.name ?? title, address: place.address ?? final.address,
          lat: place.lat ?? final.lat, lng: place.lng ?? final.lng };
      } catch (error) {
        if (!(error instanceof LinkFetchError) || (place.name === undefined && place.lat === undefined)) throw error;
      }
    }
    if (place.name === undefined && place.address === undefined && place.lat === undefined) return null;
    return dropEmpty({ kind: "place", provider, url, name: place.name, address: place.address, lat: place.lat, lng: place.lng });
  }

  private async page(url: string): Promise<{ url: string; meta: PageMeta }> {
    const got = await this.get(url, { accept: (t) => t === "text/html" || t === "application/xhtml+xml", maxBytes: PAGE_MAX_BYTES, enough: headEnded });
    return { url: got.url, meta: readPageMeta(decodeHtml(got.body, got.charset), got.url) };
  }

  /** One fetch, when one of the CONCURRENT places is free. */
  private async get(url: string, options: Omit<SafeFetchOptions, "userAgent">): Promise<SafeFetchResult> {
    if (this.running >= CONCURRENT) {
      if (this.waiting.length >= QUEUE_MAX) throw new LinkFetchError("network");
      // A finished fetch hands its place straight to the next in line (running stays counted).
      await new Promise<void>((resolve) => this.waiting.push(resolve));
    } else this.running++;
    try { return await this.fetcher(url, { ...options, userAgent: this.options.userAgent }); }
    finally {
      const next = this.waiting.shift();
      if (next) next();
      else this.running--;
    }
  }
}

/** A tile or picture's bytes, least recently used out first, under a byte budget. */
class ByteCache {
  private readonly items = new Map<string, { at: number; value: ServedAsset }>();
  private size = 0;
  constructor(private readonly budget: number) {}
  get(key: string, notBefore: number): ServedAsset | undefined {
    const item = this.items.get(key);
    if (!item) return undefined;
    this.items.delete(key);
    if (item.at < notBefore) { this.size -= item.value.bytes.length; return undefined; }
    this.items.set(key, item);
    return item.value;
  }
  set(key: string, value: ServedAsset, at: number): void {
    const old = this.items.get(key);
    if (old) { this.size -= old.value.bytes.length; this.items.delete(key); }
    if (value.bytes.length > this.budget) return;
    this.items.set(key, { at, value });
    this.size += value.bytes.length;
    for (const [k, item] of this.items) {
      if (this.size <= this.budget) break;
      this.items.delete(k);
      this.size -= item.value.bytes.length;
    }
  }
}

function https(url: string | undefined): string | undefined {
  return url?.startsWith("https://") ? url : undefined;
}

function hostOf(url: string): string | undefined {
  try { return new URL(url).hostname.replace(/^www\./, ""); } catch { return undefined; }
}

/** "Playlist · 50 Songs" says nothing a card shows better; a curator's name would. */
function playlistCurator(meta: PageMeta): string | undefined {
  return meta.description && !/·/.test(meta.description) ? meta.description : undefined;
}

function dropEmpty<const T extends object>(value: T): T {
  return Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined && v !== "")) as T;
}

export { applePlace, googlePlace } from "./places.js";
