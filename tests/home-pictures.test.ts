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
import { HomeSceneStore } from "../src/home/store.js";
import { inspectGlb } from "../src/home/model.js";
import { checkedPicture, listedPictures } from "../web/src/home/picture-source.js";
import { VersionedCache } from "../web/src/home/versioned-cache.js";
import { layoutScene } from "../web/src/home/layout.js";
import { buildNodes } from "../web/src/home/three/build.js";
import type { Mesh, MeshStandardMaterial, Object3D } from "three";
import { Resources } from "../web/src/home/three/resources.js";
import { jpegHeader, makeGlb, pngHeader, webpHeader } from "./helpers/glb.js";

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

  it("a JPEG with more metadata before its size than any fixed window: the whole file is read, and it is accepted with the right size", () => {
    // Five blocks of camera metadata, 300 KB, before the frame header: sound, and under a picture's file limit.
    const photo = jpegHeader(4_000, 3_000, 60_000, 5);
    expect(photo.length).toBeGreaterThan(256 * 1024);
    expect(photo.length).toBeLessThan(MAX_ASSET_BYTES);
    expect(imagePixelSize(photo)).toEqual({ type: "image/jpeg", width: 4_000, height: 3_000 });
    expect(pictureRefusal(photo)).toBeUndefined();
    expect(pictureRefusal(jpegHeader(9_000, 3_000, 60_000, 5))).toBe(over(9_000, 3_000));
    // The same image inside a model, as its colour: sized from the whole of it there too.
    const skin = jpegHeader(2_000, 1_500, 60_000, 5);
    const model = makeGlb({ extra: skin, doc: (doc) => {
      doc.images = [{ bufferView: 2, mimeType: "image/jpeg" }]; doc.textures = [{ source: 0 }];
      doc.materials = [{ pbrMetallicRoughness: { baseColorTexture: { index: 0 } } }]; doc.meshes[0].primitives[0].material = 0;
    } });
    expect(inspectGlb(model, model.length)).toMatchObject({ ok: true, model: { pixels: 2_000 * 1_500 } });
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
    put("camera.jpg", jpegHeader(4_000, 3_000, 60_000, 5));
    put("wide.webp", webpHeader(SIDE, 16));
    put("logo.svg", Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="100000" height="100000"/>'));
    put("bomb.png", pngHeader(16_000, 16_000));
    put("tall.jpg", jpegHeader(8, 9_000, 20_000));
    put("cut.png", pngHeader(64, 64).subarray(0, 20));
    const listed = listHomeAssets(workspace);
    expect(listed.usable.map(({ name }) => name)).toEqual(["camera.jpg", "dot.png", "logo.svg", "photo.jpg", "wide.webp"]);
    expect(Object.fromEntries(listed.refused)).toEqual({ "bomb.png": over(16_000, 16_000), "cut.png": UNSIZED, "tall.jpg": over(8, 9_000) });
    // Nothing refused is served; what is accepted is served whole.
    for (const name of ["bomb.png", "tall.jpg", "cut.png"]) expect(readHomeAsset(workspace, name)).toBeUndefined();
    expect(readHomeAsset(workspace, "dot.png")).toEqual({ bytes: PNG, type: "image/png" });
    expect(readHomeAsset(workspace, "photo.jpg")?.bytes.length).toBe(jpegHeader(4_032, 3_024, 20_000).length);
    expect(readHomeAsset(workspace, "logo.svg")?.type).toBe("image/svg+xml");
  });

  it("the check says it to Tomo as a warning with the reason: the scene is good, and a good picture is no warning", () => {
    put("bomb.png", pngHeader(16_000, 16_000));
    put("dot.png", PNG);
    const options = checkOptionsFor(listHomeAssets(workspace));
    const bad = checkHomeScene(scene("bomb.png"), options);
    expect(bad).toMatchObject({ ok: true, problems: [] });
    expect(bad.warnings).toEqual([
      `objects[0] "art": picture "bomb.png" is in home/assets/ but cannot be used: ${over(16_000, 16_000)}. Its panel stays empty (the rest of the room is drawn); replace the file, or remove the picture.`]);
    expect(checkHomeScene(scene("gone.png"), options).warnings).toEqual([
      'objects[0] "art": picture "gone.png" is not in home/assets/, so its panel stays empty (the rest of the room is drawn); put the image file there under exactly that name, or remove the picture.']);
    expect(checkHomeScene(scene("dot.png"), options)).toMatchObject({ ok: true, problems: [], warnings: [] });
  });

  it("a room with one bad picture is served as written, and an edit made after it shows up: nothing is held at the last good scene", () => {
    put("bomb.png", pngHeader(16_000, 16_000));
    put("cut.jpg", jpegHeader(64, 64).subarray(0, 12));
    put("dot.png", PNG);
    // In the folder and fine, but hung nowhere: not the scene's.
    put("spare.png", PNG);
    const room = (name: string, extra: HomeScene["objects"] = []): HomeScene => ({ version: 1, name, room: { size: [6, 3, 6], floor: "#333333", walls: "#eeeeee" }, kinds: { frame: { parts: [{ picture: "cut.jpg", size: [0.5, 0.5, 0.03] }] } },
      objects: [{ id: "desk", shape: "box" }, { id: "good", picture: "dot.png", at: [1, 1, -2.9] }, { id: "bad", picture: "bomb.png", at: [-1, 1, -2.9] }, { id: "gone", picture: "gone.png", at: [0, 2, -2.9] }, { id: "framed", kind: "frame", at: [2, 1, -2.9] }, ...extra] });
    const write = (value: HomeScene) => writeFileSync(join(workspace, "home", "scene.json"), JSON.stringify(value));
    const store = new HomeSceneStore({ workspaceDir: workspace, lastGoodPath: join(root, "last-good.json"), pollMs: 60_000 });
    write({ version: 1, name: "Before", room: { size: [6, 3, 6], floor: "#333333", walls: "#eeeeee" }, objects: [{ id: "desk", shape: "box" }] });
    expect(store.refresh().scene.name).toBe("Before");
    write(room("With a bad picture"));
    const first = store.refresh();
    expect(first.scene).toEqual(room("With a bad picture"));
    expect(first.problems).toBeUndefined();
    expect(first.warnings).toHaveLength(3);
    // Only the picture that can be used is listed for the page; the three others keep empty panels.
    expect(first.pictures).toEqual({ "dot.png": expect.stringMatching(/^[a-f0-9]{16}$/) });
    // An edit made while the bad pictures are still there takes effect.
    write(room("Edited after", [{ id: "lamp", shape: "cylinder", at: [2, 0, 2] }]));
    const second = store.refresh();
    expect(second.scene.name).toBe("Edited after");
    expect(second.scene.objects.at(-1)).toMatchObject({ id: "lamp" });
    expect(second.revision).not.toBe(first.revision);
    expect(second.problems).toBeUndefined();
    // The file put right: listed, with a new revision; replaced again: a new version.
    put("bomb.png", PNG);
    const third = store.refresh();
    expect(Object.keys(third.pictures!).sort()).toEqual(["bomb.png", "dot.png"]);
    expect(third.warnings).toHaveLength(2);
    put("dot.png", Buffer.concat([PNG, Buffer.from([0])]));
    expect(store.refresh().pictures!["dot.png"]).not.toBe(third.pictures!["dot.png"]);
    // A scene with no picture says nothing of pictures.
    write({ version: 1, room: { size: [6, 3, 6], floor: "#333333", walls: "#eeeeee" }, objects: [{ id: "desk", shape: "box" }] });
    expect(store.refresh().pictures).toBeUndefined();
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
    await expect(checkedPicture("/x", served(jpegHeader(4_000, 3_000, 60_000, 5), "image/jpeg"))).resolves.toMatchObject({ src: "blob:checked" });
    await expect(checkedPicture("/x", served(jpegHeader(4_000, 9_000, 60_000, 5), "image/jpeg"))).rejects.toThrow("picture refused");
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
    const camera = dataUrl(jpegHeader(4_000, 3_000, 60_000, 5), "image/jpeg");
    expect(await checkedPicture(camera, never)).toMatchObject({ src: camera });
    for (const bad of [dataUrl(pngHeader(16_000, 16_000), "image/png"), dataUrl(jpegHeader(9_000, 2, 60_000, 5), "image/jpeg"), dataUrl(Buffer.from("junk, not an image"), "image/png"), "data:image/png;base64,"]) {
      await expect(checkedPicture(bad, never)).rejects.toThrow();
    }
    expect(never).not.toHaveBeenCalled();
  });

  /** An <img> that loads at once whatever it is given, and says what that was. */
  const stubImages = () => {
    const given: string[] = [];
    vi.stubGlobal("Image", class { decoding = ""; naturalWidth = 4; naturalHeight = 4; onload: (() => void) | null = null; onerror: (() => void) | null = null;
      set src(value: string) { given.push(value); queueMicrotask(() => this.onload?.()); } });
    vi.stubGlobal("document", { createElement: () => ({ width: 0, height: 0, getContext: () => null }) });
    return given;
  };
  const wait = () => new Promise<void>((done) => { setTimeout(done, 10); });
  const files: Record<string, Uint8Array> = { "bomb.png": pngHeader(16_000, 16_000), "cut.png": pngHeader(8, 8).subarray(0, 20), "dot.png": PNG };
  const panels = (root: Object3D): Array<boolean> => { const drawn: boolean[] = []; root.traverse((object) => { const front = ((object as Mesh).material as MeshStandardMaterial[] | undefined)?.[4]; if (front) drawn.push((front.map?.image as { getContext?: unknown } | undefined)?.getContext !== undefined); }); return drawn; };

  it("the room never gives the browser a refused picture to decode: its panel stays empty, the others are drawn", async () => {
    const given = stubImages();
    vi.stubGlobal("fetch", vi.fn(async (url: string) => { const bytes = files[url.split("/").pop()!]; return bytes ? new Response(new Uint8Array(bytes), { headers: { "content-type": "image/png" } }) : new Response("", { status: 404 }); }));
    vi.mocked(URL.createObjectURL).mockImplementation((blob) => `blob:${(blob as Blob).size}`);
    const scene: HomeScene = { version: 1, room: { size: [6, 3, 6], floor: "#333333", walls: "#eeeeee" },
      objects: [{ id: "desk", shape: "box" }, ...["bomb.png", "cut.png", "missing.png", "dot.png"].map((picture, i) => ({ picture, size: [0.5, 0.5, 0.03] as [number, number, number], at: [i - 1.5, 1, -2.9] as [number, number, number] }))] };
    const changes = vi.fn();
    // As the embedded page and an older server have it: every picture asked for by its address.
    const built = buildNodes(layoutScene(scene).roots, new Resources((name) => `/api/v1/home/assets/${name}`, changes));
    await vi.waitFor(() => expect(given).toHaveLength(1));
    await wait();
    // Only the good one reached an <img>, as the bytes that were checked; its panel alone is drawn, and the desk is there.
    expect(given).toEqual([`blob:${PNG.length}`]);
    expect(panels(built.root)).toEqual([false, false, false, true]);
    expect(built.root.children).toHaveLength(5);
    expect(changes).toHaveBeenCalledTimes(1);
    // The embedded page's data: addresses, some arriving refused or not at all: the same.
    given.length = 0;
    const handed = (name: string) => name === "missing.png" ? Promise.reject(new Error("no picture")) : Promise.resolve(`data:image/png;base64,${Buffer.from(files[name]!).toString("base64")}`);
    const embedded = buildNodes(layoutScene(scene).roots, new Resources(handed, () => {}));
    await wait();
    expect(given).toEqual([`data:image/png;base64,${PNG.toString("base64")}`]);
    expect(panels(embedded.root)).toEqual([false, false, false, true]);
  });

  it("with the server's list, only a listed picture is asked for, by its version; the room's kept pictures are used again", async () => {
    stubImages();
    const asked: string[] = [];
    const canvas = { getContext: () => null } as unknown as HTMLCanvasElement;
    const kept = new VersionedCache<HTMLCanvasElement>(async (name, version) => { asked.push(`${name}@${version}`); return canvas; }, () => {});
    const scene: HomeScene = { version: 1, room: { size: [6, 3, 6], floor: "#333333", walls: "#eeeeee" },
      objects: [{ picture: "dot.png", at: [0, 1, -2.9] }, { picture: "bomb.png", at: [1, 1, -2.9] }, { picture: "dot.png", at: [-1, 1, -2.9] }] };
    const build = (pictures: Record<string, string> | undefined) => buildNodes(layoutScene(scene).roots,
      new Resources(() => { asked.push("by address"); return Promise.reject(new Error("unused")); }, () => {}, undefined, listedPictures(pictures, (name, version) => kept.get(name, version))));
    const first = build({ "dot.png": "v1" });
    await wait();
    // The refused one is not asked for at all; the listed one once, for both its panels.
    expect(asked).toEqual(["dot.png@v1"]);
    expect(panels(first.root)).toEqual([true, false, true]);
    // The room built again, five times, nothing changed: nothing asked for.
    for (let i = 0; i < 5; i++) { build({ "dot.png": "v1" }); await wait(); }
    expect(asked).toEqual(["dot.png@v1"]);
    // The file changed: asked for once more. The bad one put right: asked for.
    build({ "dot.png": "v2", "bomb.png": "v1" });
    await wait();
    expect(asked).toEqual(["dot.png@v1", "dot.png@v2", "bomb.png@v1"]);
    // Nothing said (the embedded page): every picture by its address.
    asked.length = 0;
    build(undefined);
    await wait();
    expect(asked).toEqual(["by address", "by address"]);
  });
});

describe("what the room keeps while it is open", () => {
  it("is loaded once for a version, again for a new one, and let go of when replaced, no longer used, or the room closes", async () => {
    const loads: string[] = [], released: string[] = [];
    const cache = new VersionedCache<string>(async (name, version) => { loads.push(`${name}@${version}`); return `${name}@${version}`; }, (item) => { released.push(item); });
    const settle = () => new Promise<void>((done) => { setTimeout(done, 0); });
    for (let i = 0; i < 4; i++) expect(await cache.get("a.png", "v1")).toBe("a.png@v1");
    await cache.get("b.png", "v1");
    expect(loads).toEqual(["a.png@v1", "b.png@v1"]);
    expect(await cache.get("a.png", "v2")).toBe("a.png@v2");
    await settle();
    expect([loads, released]).toEqual([["a.png@v1", "b.png@v1", "a.png@v2"], ["a.png@v1"]]);
    cache.keepOnly(new Set(["a.png"]));
    await settle();
    expect(released).toEqual(["a.png@v1", "b.png@v1"]);
    cache.clear();
    await settle();
    expect(released).toEqual(["a.png@v1", "b.png@v1", "a.png@v2"]);
    // After the room closed nothing is kept: asked for again.
    await cache.get("a.png", "v2");
    expect(loads).toHaveLength(4);
  });
  it("a load that failed is not kept: the next build asks again", async () => {
    const load = vi.fn<(name: string, version: string) => Promise<string>>().mockRejectedValueOnce(new Error("offline")).mockResolvedValue("ok");
    const cache = new VersionedCache<string>(load, () => {});
    await expect(cache.get("a.png", "v1")).rejects.toThrow("offline");
    await new Promise<void>((done) => { setTimeout(done, 0); });
    await expect(cache.get("a.png", "v1")).resolves.toBe("ok");
    expect(load).toHaveBeenCalledTimes(2);
  });
});
