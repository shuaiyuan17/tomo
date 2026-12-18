import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WebData } from "../src/web/data.js";
import { SessionStore } from "../src/sessions/store.js";
import { webSessionId } from "../src/web/owner.js";
import { securityHeaders } from "../src/web/security.js";
import { LinkPreviews } from "../src/web/link-preview/service.js";
import type { SafeFetchResult } from "../src/web/link-preview/safe-fetch.js";
import { WebChannel } from "../src/channels/web.js";
import { startWebService, type WebService } from "./helpers/web-http.js";

/** The link-card routes: who may ask, and how pictures and sounds are handed to the page. */

let root: string;
let web: WebService;
let asked: string[];
let channel: WebChannel;
const AUDIO = Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from("ftypM4A "), Buffer.alloc(1000, 7)]);

beforeEach(async () => {
  asked = [];
  root = mkdtempSync(join(tmpdir(), "tomo-link-http-"));
  const sessionsDir = join(root, "sessions"); const sdkSessionsDir = join(root, "sdk");
  const assetsDir = join(root, "assets"); mkdirSync(assetsDir, { recursive: true });
  writeFileSync(join(assetsDir, "index.html"), "<!doctype html>");
  const store = new SessionStore(sessionsDir, 20, sdkSessionsDir);
  store.touchSession("dm:owner");
  store.touchSession("telegram:-1"); store.setChatTitle("telegram:-1", "Anyone can post");
  store.touchSession("telegram:-2"); store.setChatTitle("telegram:-2", "The owner's equal");
  const linkPreviews = new LinkPreviews({ userAgent: "t", fetch: async (url): Promise<SafeFetchResult> => {
    asked.push(url);
    if (url.startsWith("https://itunes.apple.com/")) return { url, contentType: "text/javascript", partial: false, body: Buffer.from(JSON.stringify({ results: [{ kind: "song", trackName: "Song", previewUrl: "https://audio.test/p.m4a" }] })) };
    if (url === "https://audio.test/p.m4a") return { url, contentType: "audio/mp4", partial: false, body: AUDIO };
    return { url, contentType: "text/html", partial: false, body: Buffer.from("<head><title>Page</title></head>") };
  } });
  const owner = { name: "owner", telegram: ["test-owner"], imessage: [] as string[] };
  channel = new WebChannel(owner);
  web = await startWebService({ assetsDir, linkPreviews, subscribe: (fn) => channel.events.subscribe(fn),
    rpc: async (input) => input.method === "epoch" ? channel.events.epoch : { snapshot: channel.snapshot(), replay: null },
    data: new WebData({ sessionsDir, sdkSessionsDir, owner, cronDbPath: join(root, "jobs.json"), linkPreviewGroups: ["telegram:-2"] }) });
});
afterEach(async () => { await web?.close(); await channel?.stop(); rmSync(root, { recursive: true, force: true }); });

const preview = (sessionId: string, url: string) => web.call(`/api/v1/sessions/${sessionId}/link-preview?url=${encodeURIComponent(url)}`);
const SONG = "https://music.apple.com/us/album/x/1?i=2";

describe("link card routes", () => {
  it("offer cards in the owner's conversation and the owner's equals, never in another group", async () => {
    const sessions = web.boot.sessions.map((s) => [s.title, !!s.linkPreviews]);
    expect(sessions).toEqual(expect.arrayContaining([["Anyone can post", false], ["The owner's equal", true]]));
    expect(web.boot.sessions.find((s) => s.id === web.boot.ownerId)?.linkPreviews).toBe(true);
    expect((await preview(web.boot.ownerId!, "https://a.test/")).json()).toMatchObject({ kind: "page", title: "Page" });
    expect((await preview(webSessionId("telegram:-2"), "https://b.test/")).status).toBe(200);
    // A link posted in an ordinary group is never fetched, whoever asks.
    expect((await preview(webSessionId("telegram:-1"), "https://tracker.test/")).status).toBe(404);
    expect((await preview(webSessionId("telegram:-9"), "https://tracker.test/")).status).toBe(404);
    expect(asked).toEqual(["https://a.test/", "https://b.test/"]);
  });

  it("need the login and the API header", async () => {
    const path = `/api/v1/sessions/${web.boot.ownerId}/link-preview?url=${encodeURIComponent("https://a.test/")}`;
    expect((await web.call(path, { headers: { cookie: undefined } })).status).toBe(401);
    expect((await web.call(path, { headers: { "x-tomo-request": undefined } })).status).toBe(403);
    expect((await web.call(`/api/v1/sessions/${web.boot.ownerId}/link-preview?url=`)).status).toBe(400);
  });

  it("hand a sound to a same-origin <audio> only, in ranges, never as a page", async () => {
    const card = (await preview(web.boot.ownerId!, SONG)).json<{ audio: string }>();
    const audio = { "x-tomo-request": undefined, "sec-fetch-dest": "audio" };
    const whole = await web.call(card.audio, { headers: audio });
    expect(whole.status).toBe(200);
    expect(whole.headers["content-type"]).toBe("audio/mp4");
    expect(whole.headers["content-security-policy"]).toBe("sandbox; default-src 'none'");
    expect(whole.headers["x-content-type-options"]).toBe("nosniff");
    const part = await web.call(card.audio, { headers: { ...audio, range: "bytes=0-1" } });
    expect(part.status).toBe(206);
    expect(part.headers["content-range"]).toBe(`bytes 0-1/${AUDIO.length}`);
    expect((await web.call(card.audio, { headers: { ...audio, range: `bytes=${AUDIO.length}-` } })).status).toBe(416);
    expect((await web.call(card.audio, { headers: { ...audio, "sec-fetch-site": "cross-site" } })).status).toBe(403);
    expect((await web.call(card.audio, { headers: { ...audio, "sec-fetch-dest": "document" } })).status).toBe(403);
    expect((await web.call(card.audio, { headers: { ...audio, cookie: undefined } })).status).toBe(401);
    expect((await web.call(`/api/v1/link-assets/${"0".repeat(32)}`, { headers: audio })).status).toBe(404);
  });

  it("the page may play a sound from its own origin", () => {
    expect(securityHeaders["content-security-policy"]).toContain("media-src 'self'");
  });
});
