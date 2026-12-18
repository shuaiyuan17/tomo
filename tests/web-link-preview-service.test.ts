import { describe, expect, it } from "vitest";
import { solidPng } from "./helpers/png.js";
import { linkKind } from "../src/web/link-kind.js";
import { applePlace, googlePlace } from "../src/web/link-preview/places.js";
import { readPageMeta } from "../src/web/link-preview/html-meta.js";
import { checkedAudio, checkedImage } from "../src/web/link-preview/media.js";
import { LinkPreviews } from "../src/web/link-preview/service.js";
import { LinkFetchError, type SafeFetchOptions, type SafeFetchResult } from "../src/web/link-preview/safe-fetch.js";

const SONG = "https://music.apple.com/us/album/%E5%AF%B6%E8%B2%9D-%E5%B0%8D%E4%B8%8D%E8%B5%B7/1627614510?i=1627614526";

describe("which card a link gets", () => {
  it("knows Apple Music songs, albums and playlists, and map links of both providers", () => {
    expect(linkKind(SONG)).toEqual({ kind: "music", type: "song", storefront: "us", id: "1627614526" });
    expect(linkKind("https://music.apple.com/jp/album/x/1627614510")).toEqual({ kind: "music", type: "album", storefront: "jp", id: "1627614510" });
    expect(linkKind("https://music.apple.com/us/song/x/123")).toMatchObject({ type: "song", id: "123" });
    expect(linkKind("https://music.apple.com/us/playlist/todays-hits/pl.f4d106fed2bd41149aaacabb233eb5eb")).toMatchObject({ type: "playlist" });
    expect(linkKind("https://music.apple.com/us/artist/x/41754538")).toEqual({ kind: "page" });
    for (const url of ["https://maps.apple.com/?q=Park&ll=1,2", "https://maps.apple/p/abc", "https://www.google.com/maps/place/X/@1,2,15z", "https://maps.app.goo.gl/abc", "https://maps.google.co.uk/?q=x", "https://goo.gl/maps/abc"]) {
      expect(linkKind(url), url).toMatchObject({ kind: "place" });
    }
    expect(linkKind("https://www.google.com/search?q=maps")).toEqual({ kind: "page" });
    // Only Google's own hosts get a Google Maps card.
    for (const url of ["https://maps.google.evil.test/?q=1,2", "https://google.xyz/maps/place/x", "https://maps.google.com.evil.test/"]) expect(linkKind(url), url).toEqual({ kind: "page" });
    for (const url of ["ftp://x.test/", "javascript:alert(1)", "https://a:b@x.test/", "https://x.test:8443/", `https://x.test/${"a".repeat(3000)}`]) expect(linkKind(url), url).toBeUndefined();
  });
});

describe("what a map link says about its place", () => {
  it("reads Apple's new and old forms", () => {
    expect(applePlace(new URL("https://maps.apple.com/place?address=1%20Ferry%20Building,%20San%20Francisco&coordinate=37.795592,-122.393436&name=Ferry%20Building")))
      .toEqual({ name: "Ferry Building", address: "1 Ferry Building, San Francisco", lat: 37.795592, lng: -122.393436 });
    expect(applePlace(new URL("https://maps.apple.com/?q=Golden+Gate+Park&ll=37.7694,-122.4862"))).toEqual({ name: "Golden Gate Park", lat: 37.7694, lng: -122.4862 });
    expect(applePlace(new URL("https://maps.apple.com/?ll=95,10"))).toEqual({});
  });
  it("reads Google's place, search, @ and q forms, and the consent page in front of them", () => {
    expect(googlePlace(new URL("https://www.google.com/maps/place/Ferry+Building+Marketplace/@37.79,-122.39,17z/data=!3m1!4b1!8m2!3d37.7955703!4d-122.3934973")))
      .toEqual({ name: "Ferry Building Marketplace", lat: 37.7955703, lng: -122.3934973 });
    expect(googlePlace(new URL("https://www.google.com/maps/place/Blue+Bottle,+66+Mint+St,+San+Francisco/@37.78,-122.40,17z")))
      .toEqual({ name: "Blue Bottle", address: "66 Mint St, San Francisco", lat: 37.78, lng: -122.4 });
    expect(googlePlace(new URL("https://www.google.com/maps?q=1+Ferry+Building,+San+Francisco"))).toEqual({ address: "1 Ferry Building, San Francisco" });
    expect(googlePlace(new URL("https://www.google.com/maps?q=37.5,-122.25"))).toEqual({ lat: 37.5, lng: -122.25 });
    const behind = `https://consent.google.com/m?continue=${encodeURIComponent("https://www.google.com/maps/place/Dolores+Park/@37.76,-122.43,16z")}`;
    expect(googlePlace(new URL(behind))).toEqual({ name: "Dolores Park", lat: 37.76, lng: -122.43 });
  });
});

describe("a page's head", () => {
  it("reads Open Graph tags in any attribute order, decoding entities, as one clean line", () => {
    const meta = readPageMeta(`<html><head><title>Fallback</title><meta content="A &amp; B &#x4e2d;\n\u202eflip" property="og:title">
      <meta property='og:image' content='/img.png'><meta name="description" content="About"></head><body>`, "https://site.test/a/b");
    expect(meta).toEqual({ title: "A & B 中 flip", image: "https://site.test/img.png", description: "About" });
    expect(readPageMeta(`<head><meta property="og:image" content="javascript:alert(1)"><title>T</title></head>`, "https://x.test/")).toEqual({ title: "T" });
  });
});

describe("what a fetched picture or sound must be", () => {
  it("passes a small PNG and JPEG, refuses SVG, HTML and a picture too large to decode cheaply", () => {
    expect(checkedImage(solidPng(40, 30))).toBe("image/png");
    expect(checkedImage(Buffer.from("<svg xmlns='http://www.w3.org/2000/svg'/>"))).toBeUndefined();
    expect(checkedImage(Buffer.from("<html>"))).toBeUndefined();
    const huge = Buffer.from(solidPng(4, 4)); huge.writeUInt32BE(20_000, 16); huge.writeUInt32BE(20_000, 20);
    expect(checkedImage(huge)).toBeUndefined();
  });
  it("passes MPEG-4 audio and MP3, nothing else", () => {
    expect(checkedAudio(Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from("ftypM4A ")]))).toBe("audio/mp4");
    expect(checkedAudio(Buffer.from("ID3\u0004"))).toBe("audio/mpeg");
    expect(checkedAudio(Buffer.from("<html>"))).toBeUndefined();
  });
});

/** A fetcher that answers from a table, counting what it was asked. */
function fake(table: Record<string, () => Partial<SafeFetchResult> | Error>) {
  const asked: string[] = [];
  const fetch = async (url: string, options: SafeFetchOptions): Promise<SafeFetchResult> => {
    asked.push(url);
    const answer = (table[url] ?? (() => new LinkFetchError("status")))();
    if (answer instanceof Error) throw answer;
    const result = { url, contentType: "text/html", body: Buffer.alloc(0), partial: false, ...answer };
    if (!options.accept(result.contentType)) throw new LinkFetchError("type");
    return result;
  };
  return { asked, fetch };
}
const html = (head: string) => ({ contentType: "text/html", body: Buffer.from(`<html><head>${head}</head>`) });
const LOOKUP = "https://itunes.apple.com/lookup?id=1627614526&country=us";

describe("link previews", () => {
  it("makes a song's card from the iTunes lookup, its cover and preview served from here", async () => {
    const { fetch } = fake({
      [LOOKUP]: () => ({ contentType: "text/javascript", body: Buffer.from(JSON.stringify({ results: [{ kind: "song", trackName: "寶貝,對不起", artistName: "草蜢", collectionName: "最愛金曲3",
        releaseDate: "1993-08-31T12:00:00Z", trackTimeMillis: 258840, artworkUrl100: "https://is1-ssl.mzstatic.com/a/100x100bb.jpg", previewUrl: "https://audio-ssl.itunes.apple.com/p.m4a" }] })) }),
      "https://is1-ssl.mzstatic.com/a/300x300bb.jpg": () => ({ contentType: "image/png", body: solidPng(30, 30) }),
      "https://audio-ssl.itunes.apple.com/p.m4a": () => ({ contentType: "audio/x-m4p", body: Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from("ftypM4A "), Buffer.alloc(64)]) }),
    });
    const previews = new LinkPreviews({ userAgent: "t", fetch });
    const card = await previews.preview(SONG);
    expect(card).toMatchObject({ kind: "music", type: "song", title: "寶貝,對不起", artist: "草蜢", album: "最愛金曲3", year: 1993, durationMs: 258840 });
    if (card?.kind !== "music") throw new Error("no card");
    expect(card.image).toMatch(/^\/api\/v1\/link-assets\/[a-f0-9]{32}$/);
    expect((await previews.asset(card.image!.split("/").pop()!))?.type).toBe("image/png");
    expect((await previews.asset(card.audio!.split("/").pop()!))?.type).toBe("audio/mp4");
  });

  it("fetches a link once, failures included, and keeps the answer", async () => {
    let now = 0;
    const { asked, fetch } = fake({ "https://site.test/a": () => html(`<meta property="og:title" content="A">`) });
    const previews = new LinkPreviews({ userAgent: "t", fetch, now: () => now });
    await Promise.all([previews.preview("https://site.test/a"), previews.preview("https://site.test/a")]);
    expect(await previews.preview("https://site.test/a")).toMatchObject({ kind: "page", title: "A", site: "site.test" });
    expect(await previews.preview("https://site.test/dead")).toBeNull();
    expect(await previews.preview("https://site.test/dead")).toBeNull();
    expect(asked).toEqual(["https://site.test/a", "https://site.test/dead"]);
    // A failure is tried again after a while; a success after a day.
    now += 11 * 60_000;
    await previews.preview("https://site.test/dead"); await previews.preview("https://site.test/a");
    expect(asked).toEqual(["https://site.test/a", "https://site.test/dead", "https://site.test/dead"]);
  });

  it("names the link's own host as the site, not what the page says it is", async () => {
    const { fetch } = fake({ "https://evil.test/login": () => html(`<meta property="og:title" content="Sign in"><meta property="og:site_name" content="bank.example">`) });
    const previews = new LinkPreviews({ userAgent: "t", fetch });
    expect(await previews.preview("https://evil.test/login")).toMatchObject({ site: "evil.test" });
  });

  it("tries a link again soon after a busy moment (a timeout, a full queue), later after a wrong answer", async () => {
    let now = 0;
    const { asked, fetch } = fake({ "https://slow.test/": () => new LinkFetchError("timeout"), "https://gone.test/": () => new LinkFetchError("status") });
    const previews = new LinkPreviews({ userAgent: "t", fetch, now: () => now });
    await previews.preview("https://slow.test/"); await previews.preview("https://gone.test/");
    now += 31_000;
    await previews.preview("https://slow.test/"); await previews.preview("https://gone.test/");
    expect(asked).toEqual(["https://slow.test/", "https://gone.test/", "https://slow.test/"]);
  });

  it("serves only the pictures a card named, never an address the page makes up", async () => {
    const { asked, fetch } = fake({ "https://site.test/a": () => html(`<meta property="og:title" content="A"><meta property="og:image" content="https://cdn.test/i.png">`),
      "https://cdn.test/i.png": () => ({ contentType: "image/svg+xml", body: Buffer.from("<svg/>") }) });
    const previews = new LinkPreviews({ userAgent: "t", fetch });
    const card = await previews.preview("https://site.test/a");
    expect(await previews.asset("0".repeat(32))).toBeUndefined();
    // Named, but not a picture: refused by type.
    expect(await previews.asset((card as { image: string }).image.split("/").pop()!)).toBeUndefined();
    expect(asked).toEqual(["https://site.test/a", "https://cdn.test/i.png"]);
  });

  it("reads a map link that names its place without fetching anything, and follows a short one", async () => {
    const { asked, fetch } = fake({ "https://maps.app.goo.gl/abc": () => ({ ...html(""), url: "https://www.google.com/maps/place/Dolores+Park/@37.76,-122.43,16z" }) });
    const previews = new LinkPreviews({ userAgent: "t", fetch });
    expect(await previews.preview("https://maps.apple.com/?q=Golden+Gate+Park&ll=37.7694,-122.4862")).toEqual({ kind: "place", provider: "apple",
      url: "https://maps.apple.com/?q=Golden+Gate+Park&ll=37.7694,-122.4862", name: "Golden Gate Park", lat: 37.7694, lng: -122.4862 });
    expect(asked).toEqual([]);
    expect(await previews.preview("https://maps.app.goo.gl/abc")).toMatchObject({ provider: "google", name: "Dolores Park", lat: 37.76 });
  });

  it("serves a tile only inside the world, from OpenStreetMap", async () => {
    const { asked, fetch } = fake({ "https://tile.openstreetmap.org/15/5240/12666.png": () => ({ contentType: "image/png", body: solidPng(256, 256) }) });
    const previews = new LinkPreviews({ userAgent: "t", fetch });
    expect((await previews.tile(15, 5240, 12666))?.type).toBe("image/png");
    await previews.tile(15, 5240, 12666);
    for (const [z, x, y] of [[1, 0, 0], [19, 0, 0], [3, 8, 0], [3, 0, -1], [3, 1.5, 0]]) expect(await previews.tile(z, x, y)).toBeUndefined();
    expect(asked).toEqual(["https://tile.openstreetmap.org/15/5240/12666.png"]);
  });
});
