import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkHomeScene } from "../src/home/check.js";
import { listHomeAssets, MAX_ASSET_BYTES, pictureReads, readHomeAsset } from "../src/home/files.js";
import { imagePixelSize, pictureRefusal } from "../src/home/image-size.js";
import { PICTURE_LIMITS } from "../src/home/model-limits.js";
import type { HomeScene } from "../src/home/scene.js";
import { checkOptionsFor } from "../src/home/store.js";
import { checkedPicture } from "../web/src/home/picture-source.js";
import { Resources } from "../web/src/home/three/resources.js";
import { jpegHeader, pngHeader, webpHeader } from "./helpers/glb.js";

/**
 * A hung picture's size in pixels: read from its own header, never by
 * decoding it, on the server (what Tomo is told, what is served) and in the
 * page (what is handed to the browser). The files here are headers built in
 * code: what a header says is all either side reads.
 */

/** A real, whole 1×1 PNG. */
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");
const SIDE = PICTURE_LIMITS.side;
const over = (width: number, height: number) => `it is ${width}×${height} pixels, ${Math.max(width, height) - SIDE} over the ${SIDE} a side of a picture can be; make it smaller (the room draws it at 1024 at most)`;
const UNSIZED = "its header does not give its size in pixels (it is cut off or damaged); save it again as a plain PNG, JPEG or WebP";

describe("a picture's size by its header", () => {
  it("a small file that would decode to a huge bitmap is refused, saying the limit and by how much", () => {
    // 33 bytes that say 16,000 by 16,000: about a gigabyte once decoded.
    expect(pictureRefusal(pngHeader(16_000, 16_000))).toBe(over(16_000, 16_000));
    expect(pictureRefusal(pngHeader(SIDE + 1, 10))).toBe(over(SIDE + 1, 10));
    expect(pictureRefusal(jpegHeader(10, SIDE + 904), )).toBe(over(10, SIDE + 904));
    expect(pictureRefusal(webpHeader(9_000, 9_000))).toBe(over(9_000, 9_000));
  });

  it("a picture of ordinary size passes: exactly at the limit, a phone's photo, a screen's width, a real 1×1 PNG", () => {
    for (const head of [pngHeader(SIDE, SIDE), jpegHeader(4_032, 3_024), jpegHeader(3_024, 4_032), pngHeader(1_920, 1_080), webpHeader(2_560, 1_440), pngHeader(1, 1), PNG]) {
      expect(pictureRefusal(head)).toBeUndefined();
    }
  });

  it("a header that does not give a size is refused: nothing is decoded on a guess", () => {
    for (const head of [pngHeader(64, 64).subarray(0, 20), pngHeader(0, 64), Buffer.concat([pngHeader(64, 64).subarray(0, 8), Buffer.from("no IHDR after the signature")]),
      jpegHeader(64, 64).subarray(0, 12), webpHeader(64, 64).subarray(0, 20), Buffer.from("RIFF\0\0\0\0WEBPXXXX and then nothing known"), Buffer.alloc(0)]) {
      expect(pictureRefusal(head)).toBe(UNSIZED);
    }
  });

  it("a JPEG's size is found after its other blocks, restart and fill markers among them", () => {
    expect(imagePixelSize(jpegHeader(640, 480, 60_000))).toEqual({ type: "image/jpeg", width: 640, height: 480 });
    const plain = jpegHeader(640, 480, 8);
    // A marker that stands alone (no length) and fill bytes before the frame.
    const odd = Buffer.concat([plain.subarray(0, 2), Buffer.from([0xff, 0xd0, 0xff, 0xff, 0xff, 0x01]), plain.subarray(2)]);
    expect(imagePixelSize(odd)).toEqual({ type: "image/jpeg", width: 640, height: 480 });
  });
});

describe("pictures in home/assets/", () => {
  let root: string, workspace: string, assets: string;
  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), "tomo-home-pictures-")));
    workspace = join(root, "workspace");
    assets = join(workspace, "home", "assets");
    mkdirSync(assets, { recursive: true });
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));
  const put = (name: string, bytes: Uint8Array) => writeFileSync(join(assets, name), bytes);
  const scene = (picture: string): HomeScene => ({ version: 1, room: { size: [6, 3, 6], floor: "#333333", walls: "#eeeeee" }, objects: [{ id: "art", picture, size: [1, 1, 0.03], at: [0, 1, -2.9] }] });

  it("lists pictures of ordinary size as before, and refuses one too large in pixels or with no size, with the exact reason", () => {
    put("dot.png", PNG);
    put("photo.jpg", jpegHeader(4_032, 3_024, 20_000));
    put("wide.webp", webpHeader(SIDE, 16));
    put("logo.svg", Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="100000" height="100000"/>'));
    put("bomb.png", pngHeader(16_000, 16_000));
    put("tall.jpg", jpegHeader(8, 9_000, 20_000));
    put("cut.png", pngHeader(64, 64).subarray(0, 20));
    const listed = listHomeAssets(workspace);
    expect(listed.usable.map(({ name }) => name)).toEqual(["dot.png", "logo.svg", "photo.jpg", "wide.webp"]);
    expect(Object.fromEntries(listed.refused)).toEqual({ "bomb.png": over(16_000, 16_000), "cut.png": UNSIZED, "tall.jpg": over(8, 9_000) });
    // Nothing refused is served; what is accepted is served whole.
    for (const name of ["bomb.png", "tall.jpg", "cut.png"]) expect(readHomeAsset(workspace, name)).toBeUndefined();
    expect(readHomeAsset(workspace, "dot.png")).toEqual({ bytes: PNG, type: "image/png" });
    expect(readHomeAsset(workspace, "photo.jpg")?.bytes.length).toBe(jpegHeader(4_032, 3_024, 20_000).length);
    expect(readHomeAsset(workspace, "logo.svg")?.type).toBe("image/svg+xml");
  });

  it("the check says it to Tomo as the picture problem it already had, with the reason; a good picture is no problem", () => {
    put("bomb.png", pngHeader(16_000, 16_000));
    put("dot.png", PNG);
    const options = checkOptionsFor(listHomeAssets(workspace));
    expect(checkHomeScene(scene("bomb.png"), options).problems).toEqual([
      `objects[0] "art": picture "bomb.png" is in home/assets/ but cannot be used: ${over(16_000, 16_000)}. Replace the file, or remove the picture.`]);
    expect(checkHomeScene(scene("dot.png"), options)).toMatchObject({ ok: true, problems: [] });
  });

  it("the file size limit is still asked first, and nothing of an oversized file is sized", () => {
    put("big.png", Buffer.concat([pngHeader(16_000, 16_000), Buffer.alloc(MAX_ASSET_BYTES)]));
    const before = pictureReads.count;
    expect(listHomeAssets(workspace).refused.get("big.png")).toMatch(/^it is \d+ KiB; a picture can be at most 512 KiB$/);
    expect(pictureReads.count).toBe(before);
  });

  it("a picture's header is sized once, then again only when the file changed", () => {
    put("photo.jpg", jpegHeader(640, 480, 20_000));
    put("dot.png", PNG);
    const before = pictureReads.count;
    for (let i = 0; i < 4; i++) { listHomeAssets(workspace); readHomeAsset(workspace, "photo.jpg"); }
    expect(pictureReads.count - before).toBe(2);
    // The same length, another size inside, another time: sized again, and now refused.
    put("photo.jpg", jpegHeader(640, 9_000, 20_000));
    utimesSync(join(assets, "photo.jpg"), new Date(2_000_000_000_000), new Date(2_000_000_000_000));
    expect(listHomeAssets(workspace).refused.get("photo.jpg")).toBe(over(640, 9_000));
    expect(pictureReads.count - before).toBe(3);
  });
});

describe("the page, before the browser decodes a picture", () => {
  const served = (bytes: Uint8Array, type: string) => vi.fn(async () => ({ type, bytes: new Uint8Array(bytes) }));
  const dataUrl = (bytes: Uint8Array, type: string) => `data:${type};base64,${Buffer.from(bytes).toString("base64")}`;
  beforeEach(() => { vi.stubGlobal("URL", Object.assign(URL, { createObjectURL: vi.fn(() => "blob:checked"), revokeObjectURL: vi.fn() })); });
  afterEach(() => vi.unstubAllGlobals());

  it("hands on the very bytes it checked, and refuses one too large or with no size", async () => {
    const ok = await checkedPicture("/api/v1/home/assets/dot.png?r=1", served(PNG, "image/png"));
    expect(ok.src).toBe("blob:checked");
    const blob = vi.mocked(URL.createObjectURL).mock.calls[0]![0] as Blob;
    expect([blob.type, Buffer.from(await blob.arrayBuffer()).equals(PNG)]).toEqual(["image/png", true]);
    ok.release();
    expect(URL.revokeObjectURL).toHaveBeenCalledWith("blob:checked");
    vi.mocked(URL.createObjectURL).mockClear();
    for (const [bytes, type] of [[pngHeader(16_000, 16_000), "image/png"], [pngHeader(SIDE + 1, 1), "image/png"], [jpegHeader(1, 9_000, 30_000), "image/jpeg"], [Buffer.from("not an image"), "image/png"], [pngHeader(64, 64).subarray(0, 20), "image/png"]] as const) {
      await expect(checkedPicture("/api/v1/home/assets/x", served(bytes, type))).rejects.toThrow("picture refused");
    }
    expect(URL.createObjectURL).not.toHaveBeenCalled();
    await expect(checkedPicture("/x", served(pngHeader(SIDE, SIDE), "image/png"))).resolves.toMatchObject({ src: "blob:checked" });
    await expect(checkedPicture("/x", served(jpegHeader(4_032, 3_024, 30_000), "image/jpeg"))).resolves.toMatchObject({ src: "blob:checked" });
    // An SVG has no pixels of its own: passed on, whatever size it names.
    await expect(checkedPicture("/x", served(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="100000" height="100000"/>'), "image/svg+xml"))).resolves.toMatchObject({ src: "blob:checked" });
    await expect(checkedPicture("/x", async () => { throw new Error("no picture"); })).rejects.toThrow("no picture");
  });

  it("the embedded page's pictures (handed over as data: addresses) are checked the same way, without a request", async () => {
    const never = vi.fn(async () => { throw new Error("no request is made for a data: address"); });
    const small = dataUrl(PNG, "image/png");
    expect(await checkedPicture(small, never)).toMatchObject({ src: small });
    const photo = dataUrl(Buffer.concat([jpegHeader(4_032, 3_024, 60_000), Buffer.alloc(50_000)]), "image/jpeg");
    expect(await checkedPicture(photo, never)).toMatchObject({ src: photo });
    const svg = dataUrl(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="100000" height="100000"/>'), "image/svg+xml");
    expect(await checkedPicture(svg, never)).toMatchObject({ src: svg });
    for (const bad of [dataUrl(pngHeader(16_000, 16_000), "image/png"), dataUrl(jpegHeader(9_000, 2, 60_000), "image/jpeg"), dataUrl(Buffer.from("junk, not an image"), "image/png"), "data:image/png;base64,"]) {
      await expect(checkedPicture(bad, never)).rejects.toThrow();
    }
    expect(never).not.toHaveBeenCalled();
  });

  it("the room never gives the browser a refused picture to decode: its panel stays blank, the others are drawn", async () => {
    const given: string[] = [];
    vi.stubGlobal("Image", class { decoding = ""; onload: (() => void) | null = null; onerror: (() => void) | null = null; set src(value: string) { given.push(value); } });
    const files: Record<string, Uint8Array> = { "bomb.png": pngHeader(16_000, 16_000), "cut.png": pngHeader(8, 8).subarray(0, 20), "dot.png": PNG };
    vi.stubGlobal("fetch", vi.fn(async (url: string) => { const bytes = files[url.split("/").pop()!]; return bytes ? new Response(new Uint8Array(bytes), { headers: { "content-type": "image/png" } }) : new Response("", { status: 404 }); }));
    const created = vi.mocked(URL.createObjectURL);
    created.mockImplementation((blob) => `blob:${(blob as Blob).size}`);
    const use = vi.fn();
    const resources = new Resources((name) => `/api/v1/home/assets/${name}`, () => {});
    for (const name of ["bomb.png", "cut.png", "missing.png", "dot.png"]) resources.picture(name, use);
    await vi.waitFor(() => expect(given).toHaveLength(1));
    await new Promise<void>((done) => { setTimeout(done, 10); });
    // Only the good one reached an <img>, as the bytes that were checked.
    expect(given).toEqual([`blob:${PNG.length}`]);
    expect(vi.mocked(fetch).mock.calls.map(([url]) => String(url).split("/").pop())).toEqual(["bomb.png", "cut.png", "missing.png", "dot.png"]);
    // The embedded page: an address that arrives later is checked as well.
    given.length = 0;
    const embedded = new Resources((name) => Promise.resolve(`data:image/png;base64,${Buffer.from(files[name]!).toString("base64")}`), () => {});
    for (const name of ["bomb.png", "dot.png"]) embedded.picture(name, use);
    await new Promise<void>((done) => { setTimeout(done, 10); });
    expect(given).toEqual([`data:image/png;base64,${PNG.toString("base64")}`]);
    expect(use).not.toHaveBeenCalled();
  });
});
