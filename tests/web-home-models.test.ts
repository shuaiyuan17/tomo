import { describe, expect, it, vi } from "vitest";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { Box3, Group, Mesh, type MeshStandardMaterial, type Object3D } from "three";
import { inspectGlb, MODEL_LIMITS, type ServedModel } from "../src/home/model.js";
import type { HomeScene } from "../src/home/scene.js";
import { layoutScene, type LayoutNode } from "../web/src/home/layout.js";
import { ModelCache } from "../web/src/home/model-cache.js";
import { buildNodes } from "../web/src/home/three/build.js";
import { parseModel, type DecodeImage } from "../web/src/home/three/models.js";
import { Resources, type LoadedModel } from "../web/src/home/three/resources.js";
import { makeGlb, pngHeader, type GlbDoc } from "./helpers/glb.js";

/**
 * 3D models in the home, on the page's side: that a room without one loads
 * no model code, that the reader draws what the server measured and has no
 * way out of the file, and that a model that fails costs only itself.
 */

const WEB = join(import.meta.dirname, "..", "web", "src");
function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => entry.isDirectory() ? sources(join(dir, entry.name)) : /\.tsx?$/.test(entry.name) ? [join(dir, entry.name)] : []);
}
const bytesOf = (file: Buffer): ArrayBuffer => file.buffer.slice(file.byteOffset, file.byteOffset + file.length) as ArrayBuffer;
const noImages: DecodeImage = () => Promise.reject(new Error("no image expected"));
const fake = (triangles = 4): LoadedModel & { made: Object3D[]; disposed: number } => {
  const model = { triangles, made: [] as Object3D[], disposed: 0, instance: () => { const copy = new Group(); model.made.push(copy); return copy; }, dispose: () => { model.disposed++; } };
  return model;
};
const settle = () => new Promise<void>((done) => { setTimeout(done, 0); });

describe("a room without models loads no model code", () => {
  const files = sources(WEB).map((path) => ({ path: path.slice(WEB.length + 1), text: readFileSync(path, "utf8") }));

  it("the reader is imported in one place, on demand", () => {
    const importers = files.filter(({ text }) => /three\/models(\.js)?["']/.test(text)).map(({ path, text }) => ({ path, lines: text.split("\n").filter((line) => /three\/models(\.js)?["']/.test(line)) }));
    expect(importers).toEqual([{ path: join("home", "room-view.tsx"), lines: ['const loadModels = chunk(() => import("./three/models.js"));'] }]);
  });

  it("no general glTF loader is in the bundle: the reader is the home's own", () => {
    const loaders = files.filter(({ text }) => /from\s+["']three\/(examples|addons)\/[^"']*(loaders|GLTF|DRACO|KTX2)/i.test(text) || /\bGLTFLoader\b/.test(text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "")));
    expect(loaders.map(({ path }) => path)).toEqual([]);
  });

  it("the reader brings no three.js the room does not already use, so the three.js chunk is the same with or without it", () => {
    const named = (text: string): string[] => [...text.matchAll(/import\s*\{([^}]*)\}\s*from\s*["']three["']/g)].flatMap((match) => match[1]!.split(",").map((name) => name.trim()).filter((name) => name && !name.startsWith("type ")));
    const reader = named(files.find(({ path }) => path === join("home", "three", "models.ts"))!.text);
    const room = new Set(files.filter(({ path }) => path !== join("home", "three", "models.ts")).flatMap(({ text }) => named(text)));
    expect(reader.length).toBeGreaterThan(3);
    expect(reader.filter((name) => !room.has(name))).toEqual([]);
  });

  it("the embedded page has no model source: it draws the room without models", () => {
    const embed = files.filter(({ path }) => path.startsWith(join("home", "embed")));
    expect(embed.length).toBeGreaterThan(2);
    for (const { text } of embed) expect(text).not.toMatch(/models?\.js|model-cache/);
    expect(files.find(({ path }) => path === join("home", "embed", "main.ts"))!.text).toContain("new HomeStage(canvas, pictures)");
  });

  it("the stage asks for a model only when the scene draws one, and once however often it is placed", async () => {
    const scene = (objects: HomeScene["objects"]): HomeScene => ({ version: 1, room: { size: [6, 3, 6], floor: "#a9825b", walls: "#d9cdb6" }, objects });
    const served: Record<string, ServedModel> = { "fern.glb": { bytes: 10, triangles: 4, pieces: 1, vertices: 3, pixels: 0, size: [2, 4, 1], min: [10, 0, 0], version: "v1" } };
    const source = vi.fn(async () => fake());
    const build = (home: HomeScene, models = served) => buildNodes(layoutScene(home, undefined, models).roots, new Resources(() => "", () => {}, source));

    build(scene([{ shape: "box" }, { shape: "sphere", at: [1, 0, 0] }]));
    // Named in the scene but not among the models that are drawn (refused, missing, over a limit): not asked for either.
    build(scene([{ shape: "box" }, { model: "fern.glb" }]), {});
    expect(source).not.toHaveBeenCalled();

    build(scene([{ model: "fern.glb" }, { model: "fern.glb", at: [1, 0, 0] }, { shape: "box" }]));
    expect(source.mock.calls).toEqual([["fern.glb"]]);
  });
});

describe("placing a model", () => {
  const served: Record<string, ServedModel> = { "fern.glb": { bytes: 10, triangles: 4, pieces: 1, vertices: 3, pixels: 0, size: [2, 4, 1], min: [10, 0, 0], version: "v1" } };
  const scene: HomeScene = { version: 1, room: { size: [6, 3, 6], floor: "#a9825b", walls: "#d9cdb6" },
    objects: [{ id: "fern", model: "fern.glb", at: [1, 0, 1], scale: 0.5 }, { id: "bird", shape: "box", size: [0.1, 0.1, 0.1], on: "fern" }, { id: "gone", model: "gone.glb" }, { id: "desk", shape: "box" }] };

  it("stands on the base centre of its bounding box, sized by its file and `scale`, and carries what is on it", () => {
    const layout = layoutScene(scene, undefined, served);
    const fern = layout.roots[0]!;
    expect(fern).toMatchObject({ type: "model", model: "fern.glb", size: [2, 4, 1], scale: 0.5, modelAt: [-11, -0, -0.5], box: { min: [-0.5, 0, -0.25], max: [0.5, 2, 0.25] } });
    expect(fern.carried[0]).toMatchObject({ type: "shape", at: [0, 2, 0] });
    // A model that is not drawn is an empty group: it takes no room and breaks nothing.
    expect(layout.roots[1]).toMatchObject({ type: "group", children: [] });
    expect(layout.roots[1]!.model).toBeUndefined();
    expect(layout.roots.map((node: LayoutNode) => node.type)).toEqual(["model", "group", "shape"]);
    expect(layoutScene(scene).roots.map((node) => node.type)).toEqual(["group", "group", "shape"]);
  });

  const meshes = (root: Object3D): number => { let n = 0; root.traverse((object) => { if ((object as Mesh).isMesh) n++; }); return n; };

  it("a model that cannot be loaded costs only itself: the rest of the room is built and stays", async () => {
    const changes = vi.fn();
    const resources = new Resources(() => "", changes, (name) => name === "fern.glb" ? Promise.reject(new Error("broken")) : Promise.resolve(fake()));
    const built = buildNodes(layoutScene(scene, undefined, { ...served, "gone.glb": served["fern.glb"]! }).roots, resources);
    expect(meshes(built.root)).toBe(2);
    await settle();
    // The other model arrived and was placed; the broken one's part stays empty.
    expect(meshes(built.root)).toBe(2);
    expect(changes).toHaveBeenCalledTimes(1);
    // A source that throws at once, a model that fails as it is placed: the same.
    const thrower = new Resources(() => "", () => {}, () => { throw new Error("no loader"); });
    expect(meshes(buildNodes(layoutScene(scene, undefined, served).roots, thrower).root)).toBe(2);
    // The first copy fails, the second placement of the same model is still made.
    let copies = 0;
    const sour: LoadedModel = { triangles: 1, instance: () => { if (copies++ === 0) throw new Error("bad copy"); return new Mesh(); }, dispose: () => {} };
    const soured = new Resources(() => "", () => {}, () => Promise.resolve(sour));
    const twice: HomeScene = { ...scene, objects: [...scene.objects, { model: "fern.glb", at: [2, 0, 0] }] };
    const room = buildNodes(layoutScene(twice, undefined, served).roots, soured);
    await settle();
    expect(copies).toBe(2);
    expect(meshes(room.root)).toBe(3);
  });

  it("each placement gets a copy, moved so the box stands on the part; the scene's end disposes the model", async () => {
    const model = fake();
    const resources = new Resources(() => "", () => {}, () => Promise.resolve(model));
    const twice: HomeScene = { ...scene, objects: [{ model: "fern.glb" }, { model: "fern.glb", at: [2, 0, 0] }] };
    const built = buildNodes(layoutScene(twice, undefined, served).roots, resources);
    await settle();
    expect(model.made).toHaveLength(2);
    expect(model.made[0]!.parent!.position.toArray()).toEqual([-11, -0, -0.5]);
    expect(built.root.children).toHaveLength(2);
    resources.dispose();
    expect(model.disposed).toBe(1);
    // One that arrives after the scene is gone is disposed, not placed.
    const late = fake();
    const gone = new Resources(() => "", () => {}, () => Promise.resolve(late));
    buildNodes(layoutScene(twice, undefined, served).roots, gone);
    gone.dispose();
    await settle();
    expect(late.made).toHaveLength(0);
    expect(late.disposed).toBe(1);
  });

  it("a model that loads as more triangles than one may have is not placed", async () => {
    const heavy = fake(MODEL_LIMITS.triangles + 1), fine = fake(MODEL_LIMITS.triangles);
    for (const [model, placed] of [[heavy, 0], [fine, 1]] as const) {
      buildNodes(layoutScene(scene, undefined, served).roots, new Resources(() => "", () => {}, () => Promise.resolve(model)));
      await settle();
      expect(model.made).toHaveLength(placed);
    }
    expect(heavy.disposed).toBe(1);
  });
});

describe("the model reader", () => {
  const box = (root: Object3D) => { root.updateMatrixWorld(true); const b = new Box3().setFromObject(root); return { min: b.min.toArray(), max: b.max.toArray() }; };

  it("draws what the server measured: the same triangles, the same box", async () => {
    for (const doc of [undefined, (d: GlbDoc) => { d.scenes[0].nodes = [1]; d.nodes = [{ mesh: 0 }, { children: [0, 2], matrix: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 5, 0, 1] }, { mesh: 0, rotation: [0, 0, Math.SQRT1_2, Math.SQRT1_2] }]; }]) {
      const file = makeGlb({ triangles: 6, ...(doc ? { doc } : {}) });
      const judged = inspectGlb(file, file.length);
      const model = await parseModel(bytesOf(file), noImages);
      if (!judged.ok) throw new Error(judged.reason);
      expect(model.triangles).toBe(judged.model.triangles);
      const drawn = box(model.instance());
      drawn.min.forEach((value, axis) => expect(value).toBeCloseTo(judged.model.min[axis]!, 4));
      drawn.max.forEach((value, axis) => expect(value).toBeCloseTo(judged.model.min[axis]! + judged.model.size[axis]!, 4));
    }
  });

  it("copies share geometry and materials; meshes cast and take shadows; strips become triangles", async () => {
    const model = await parseModel(bytesOf(makeGlb({ triangles: 4, doc: (doc) => { doc.meshes[0].primitives[0].mode = 5; doc.materials = [{ pbrMetallicRoughness: { baseColorFactor: [1, 0, 0, 1], metallicFactor: 1 }, doubleSided: true }]; doc.meshes[0].primitives[0].material = 0; } })), noImages);
    expect(model.triangles).toBe(10);
    const find = (root: Object3D): Mesh => { let found: Mesh | undefined; root.traverse((object) => { if ((object as Mesh).isMesh) found = object as Mesh; }); return found!; };
    const one = find(model.instance()), two = find(model.instance());
    expect(one).not.toBe(two);
    expect(one.geometry).toBe(two.geometry);
    expect(one.material).toBe(two.material);
    expect([one.castShadow, one.receiveShadow]).toEqual([true, true]);
    const material = one.material as MeshStandardMaterial;
    expect(material.color.getHexString()).toBe("ff0000");
    expect(material.side).toBe(2);
    // Held low: the room has nothing for metal to mirror.
    expect(material.metalness).toBe(0.4);
    // With a metal map (not read), the factor left out means "as the map says": nothing is drawn as metal.
    const mapped = await parseModel(bytesOf(makeGlb({ doc: (doc) => { doc.materials = [{ pbrMetallicRoughness: { metallicRoughnessTexture: { index: 0 } } }]; doc.meshes[0].primitives[0].material = 0; } })), noImages);
    expect((find(mapped.instance()).material as MeshStandardMaterial).metalness).toBe(0);
    expect(material.flatShading).toBe(true);
  });

  it("an embedded image is decoded from the file's own bytes, once, and only if a material shows it", async () => {
    const pixels = pngHeader(256, 128);
    const withImage = (use: boolean) => makeGlb({ extra: pixels, doc: (doc) => {
      doc.images = [{ bufferView: 2, mimeType: "image/png" }];
      doc.textures = [{ source: 0 }, { source: 0 }];
      doc.materials = [use ? { pbrMetallicRoughness: { baseColorTexture: { index: 0 } }, emissiveTexture: { index: 1 } } : {}];
      doc.meshes[0].primitives[0].material = 0;
    } });
    const canvas = { width: 2, height: 2 } as HTMLCanvasElement;
    const decode = vi.fn<DecodeImage>(async () => canvas);
    const model = await parseModel(bytesOf(withImage(true)), decode);
    expect(decode).toHaveBeenCalledTimes(1);
    expect(Buffer.from(decode.mock.calls[0]![0]).equals(pixels)).toBe(true);
    expect(decode.mock.calls[0]![1]).toBe("image/png");
    let map: unknown;
    model.instance().traverse((object) => { if ((object as Mesh).isMesh) map = ((object as Mesh).material as MeshStandardMaterial).map?.image; });
    expect(map).toBe(canvas);
    decode.mockClear();
    await parseModel(bytesOf(withImage(false)), decode);
    expect(decode).not.toHaveBeenCalled();
  });

  it("an image is sized by its header before it is decoded: one too large, unsized or not the kind it says is never handed to the browser", async () => {
    const shown = (image: Uint8Array, mimeType = "image/png", count = 1) => makeGlb({ extra: image, doc: (doc) => {
      doc.images = Array.from({ length: count }, () => ({ bufferView: 2, mimeType }));
      doc.textures = doc.images.map((_: unknown, source: number) => ({ source }));
      doc.materials = doc.images.map((_: unknown, index: number) => ({ pbrMetallicRoughness: { baseColorTexture: { index } } }));
      doc.meshes[0].primitives = doc.materials.map((_: unknown, material: number) => ({ attributes: { POSITION: 0 }, indices: 1, material }));
    } });
    const decode = vi.fn<DecodeImage>(async () => ({ width: 1, height: 1 }) as HTMLCanvasElement);
    for (const file of [shown(pngHeader(16_000, 16_000)), shown(pngHeader(MODEL_LIMITS.imageSide + 1, 1)), shown(Buffer.from("no header here, only bytes")), shown(pngHeader(64, 64), "image/jpeg")]) {
      await expect(parseModel(bytesOf(file), decode)).rejects.toThrow();
    }
    expect(decode).not.toHaveBeenCalled();
    // Together over a model's pixels: the first two are within it, the third is not decoded.
    await expect(parseModel(bytesOf(shown(pngHeader(2_048, 2_048), "image/png", 3)), decode)).rejects.toThrow();
    expect(decode).toHaveBeenCalledTimes(2);
    decode.mockClear();
    await expect(parseModel(bytesOf(shown(pngHeader(MODEL_LIMITS.imageSide, 16))), decode)).resolves.toMatchObject({ triangles: 2 });
    expect(decode).toHaveBeenCalledTimes(1);
  });

  it("decodes exactly the images the server counted: colour and glow, never a normal or metal map, whatever those hold", async () => {
    const colour = pngHeader(2_048, 2_048), other = pngHeader(16_000, 16_000);
    const bin = Buffer.concat([colour, Buffer.alloc(3), other, Buffer.alloc(3)]);
    const file = (materials: unknown[]) => makeGlb({ extra: bin, doc: (doc) => {
      const start = doc.bufferViews[2].byteOffset;
      doc.bufferViews.splice(2, 1, { buffer: 0, byteOffset: start, byteLength: 33 }, { buffer: 0, byteOffset: start + 36, byteLength: 33 });
      doc.images = [{ bufferView: 2, mimeType: "image/png" }, { bufferView: 3, mimeType: "image/png" }, { bufferView: 3, mimeType: "image/png" }];
      doc.textures = [{ source: 0 }, { source: 1 }, { source: 2 }];
      doc.materials = materials;
      doc.meshes[0].primitives[0].material = 0;
    } });
    const decode = vi.fn<DecodeImage>(async () => ({ width: 1, height: 1 }) as HTMLCanvasElement);
    // The usual set: the colour is decoded; the 16,000-pixel normal and metal maps are never handed over.
    const usual = file([{ pbrMetallicRoughness: { baseColorTexture: { index: 0 }, metallicRoughnessTexture: { index: 2 } }, normalTexture: { index: 1 }, occlusionTexture: { index: 2 } }]);
    const judged = inspectGlb(usual, usual.length);
    expect(judged).toMatchObject({ ok: true, model: { pixels: 2_048 * 2_048 } });
    await expect(parseModel(bytesOf(usual), decode)).resolves.toMatchObject({ triangles: 2 });
    expect(decode.mock.calls.map(([bytes]) => Buffer.from(bytes).equals(colour))).toEqual([true]);
    // What the page decodes is what the server sized, file for file: the shared list.
    for (const materials of [[{ emissiveTexture: { index: 1 } }], [{ pbrMetallicRoughness: { baseColorTexture: { index: 2 } } }], [{}, { emissiveTexture: { index: 0 } }, { normalTexture: { index: 1 } }]]) {
      decode.mockClear();
      const made = file(materials), server = inspectGlb(made, made.length);
      const page = await parseModel(bytesOf(made), decode).then(() => true, () => false);
      expect([materials, page]).toEqual([materials, server.ok]);
      expect(decode.mock.calls.length).toBe(server.ok ? 1 : 0);
    }
  });

  /** `textures`: for each material, the glTF texture it shows; `samplers`: for each glTF texture, its sampler (all show image 0). */
  it.each<[string, number[], Array<number | undefined>, { textures: number; sources: number; acrossCopies: number }]>([
    ["six materials, each through a glTF texture of its own, all of one image shown one way", [0, 1, 2, 3, 4, 5], [undefined, undefined, 0, 0, 2, undefined], { textures: 1, sources: 1, acrossCopies: 1 }],
    ["six materials through one glTF texture", [0, 0, 0, 0, 0, 0], [undefined], { textures: 1, sources: 1, acrossCopies: 1 }],
    ["one image shown two ways (repeated, held at the edge)", [0, 1, 2, 3], [0, 1, 0, 1], { textures: 2, sources: 2, acrossCopies: 2 }],
  ])("one image shown the same way is one texture, in every copy of the model, and is decoded once (%s)", async (_name, textures, samplers, expected) => {
    const glb = makeGlb({ extra: pngHeader(64, 64), doc: (doc) => {
      doc.images = [{ bufferView: 2, mimeType: "image/png" }];
      doc.samplers = [{ wrapS: 10497, wrapT: 10497 }, { wrapS: 33071, wrapT: 33071 }, {}];
      doc.textures = samplers.map((sampler) => ({ source: 0, ...(sampler === undefined ? {} : { sampler }) }));
      doc.materials = textures.map((index, i) => i % 2 ? { emissiveTexture: { index } } : { pbrMetallicRoughness: { baseColorTexture: { index } } });
      doc.meshes[0].primitives = textures.map((_t, material) => ({ attributes: { POSITION: 0 }, indices: 1, material }));
    } });
    const decode = vi.fn<DecodeImage>(async () => ({ width: 64, height: 64 }) as HTMLCanvasElement);
    const model = await parseModel(bytesOf(glb), decode);
    const maps = (root: Object3D) => { const found: unknown[] = []; root.traverse((object) => { const material = (object as Mesh).material as MeshStandardMaterial | undefined; if (material) found.push(material.map ?? material.emissiveMap); }); return found; };
    const first = maps(model.instance()), second = maps(model.instance());
    expect(first).toHaveLength(textures.length);
    // What is sent to the graphics card is counted by texture object, and by the image source each holds.
    expect({ decoded: decode.mock.calls.length, textures: new Set(first).size, sources: new Set(first.map((map) => (map as { source: unknown }).source)).size, acrossCopies: new Set([...first, ...second]).size })
      .toEqual({ decoded: 1, ...expected });
  });

  it("the server's limits on pieces and points are held again, before the memory is set aside", async () => {
    const pieces = (primitives: number, nodes: number) => makeGlb({ triangles: 1, doc: (doc) => {
      doc.meshes[0].primitives = Array.from({ length: primitives }, () => ({ attributes: { POSITION: 0 }, indices: 1 }));
      doc.nodes = Array.from({ length: nodes }, () => ({ mesh: 0 }));
      doc.scenes[0].nodes = doc.nodes.map((_: unknown, i: number) => i);
    } });
    const points = (primitives: number, held: number) => makeGlb({ triangles: 1, extra: new Uint8Array(held * 12), doc: (doc) => {
      doc.accessors.push({ bufferView: 2, componentType: 5126, count: held, type: "VEC3", min: [0, 0, 0], max: [1, 2, 0.5] });
      doc.meshes[0].primitives = Array.from({ length: primitives }, () => ({ attributes: { POSITION: 2 }, indices: 1 }));
    } });
    // The reviewer's two files (20,000 pieces; 300 pieces of 60,000 points each), and each limit passed by one.
    for (const file of [pieces(20, 1_000), pieces(1, MODEL_LIMITS.pieces + 1), points(300, 60_000), points(2, MODEL_LIMITS.vertices / 2 + 1)]) {
      await expect(parseModel(bytesOf(file), noImages)).rejects.toThrow();
    }
    // The 300-piece file is given up at its second piece: 120,000 points would be over, and they are never copied.
    const before = process.memoryUsage().arrayBuffers;
    await expect(parseModel(bytesOf(points(300, 60_000)), noImages)).rejects.toThrow();
    expect(process.memoryUsage().arrayBuffers - before).toBeLessThan(8 * 1024 * 1024);
    await expect(parseModel(bytesOf(pieces(10, 10)), noImages)).resolves.toMatchObject({ triangles: 100 });
    await expect(parseModel(bytesOf(points(2, MODEL_LIMITS.vertices / 2)), noImages)).resolves.toMatchObject({ triangles: 2 });
    // The other things a point has (normals, picture coordinates, colours) must be as many as the points.
    await expect(parseModel(bytesOf(makeGlb({ doc: (doc) => { doc.accessors.push({ bufferView: 0, componentType: 5126, count: 2, type: "VEC3" }); doc.meshes[0].primitives[0].attributes.NORMAL = 2; } })), noImages)).rejects.toThrow();
  });

  it("has no way out of the file: nothing is fetched, whatever the file names", async () => {
    const fetched = vi.fn(() => Promise.reject(new Error("no network in the reader")));
    vi.stubGlobal("fetch", fetched);
    vi.stubGlobal("XMLHttpRequest", class { constructor() { fetched(); } });
    vi.stubGlobal("Image", class { set src(_value: string) { fetched(); } });
    try {
      const decode = vi.fn<DecodeImage>(async () => ({ width: 1, height: 1 }) as HTMLCanvasElement);
      const outside = [
        (doc: GlbDoc) => { doc.images = [{ uri: "https://example.com/skin.png", bufferView: 2, mimeType: "image/png" }]; doc.textures = [{ source: 0 }]; doc.materials = [{ pbrMetallicRoughness: { baseColorTexture: { index: 0 } } }]; doc.meshes[0].primitives[0].material = 0; },
        (doc: GlbDoc) => { doc.images = [{ uri: "data:image/png;base64,AAAA" }]; doc.textures = [{ source: 0 }]; doc.materials = [{ emissiveTexture: { index: 0 } }]; doc.meshes[0].primitives[0].material = 0; },
      ];
      // The server refuses these; were one to reach the page, the reader does not read it either.
      for (const doc of outside) await expect(parseModel(bytesOf(makeGlb({ doc, extra: pngHeader(8, 8) })), decode)).rejects.toThrow();
      expect(decode).not.toHaveBeenCalled();
      // Things the reader does not act on change nothing and open nothing.
      const ignored = makeGlb({ doc: (doc) => {
        doc.buffers[0].uri = "https://example.com/model.bin";
        doc.extensionsUsed = ["KHR_lights_punctual", "KHR_draco_mesh_compression"];
        doc.extensions = { KHR_lights_punctual: { lights: [{ type: "point" }] } };
        doc.nodes[0].extensions = { KHR_lights_punctual: { light: 0 } };
        doc.animations = [{ channels: [], samplers: [] }];
        doc.cameras = [{ type: "perspective", perspective: { yfov: 1, znear: 0.1 } }];
        doc.nodes[0].camera = 0;
      } });
      const root = (await parseModel(bytesOf(ignored), decode)).instance();
      const kinds = new Set<string>();
      root.traverse((object) => kinds.add(object.type));
      expect([...kinds].sort()).toEqual(["Group", "Mesh"]);
      expect(fetched).not.toHaveBeenCalled();
    } finally { vi.unstubAllGlobals(); }
  });

  it.each<[string, Buffer]>([
    ["cut off", makeGlb().subarray(0, 60)],
    ["not a glb", Buffer.from("plain text, forty bytes and a little more of it")],
    ["a view past the end", makeGlb({ doc: (doc) => { doc.bufferViews[0].byteLength = 9999; } })],
    ["an index past its points", makeGlb({ doc: (doc) => { doc.accessors[0].count = 2; } })],
    ["more triangles than one may have", makeGlb({ triangles: MODEL_LIMITS.triangles + 1 })],
    ["over the limit through many nodes", makeGlb({ triangles: 15_000, doc: (doc) => { doc.nodes.push({ mesh: 0 }); doc.scenes[0].nodes.push(1); } })],
    ["a loop of nodes", makeGlb({ doc: (doc) => { doc.nodes[0].children = [0]; } })],
    ["sparse points", makeGlb({ doc: (doc) => { doc.accessors[0].sparse = { count: 1 }; } })],
    ["nothing to draw", makeGlb({ doc: (doc) => { delete doc.nodes[0].mesh; } })],
  ])("a file it cannot read whole (%s) is refused, not half drawn", async (_name, file) => {
    await expect(parseModel(bytesOf(Buffer.from(file)), noImages)).rejects.toThrow();
  });
});

describe("the room's model cache", () => {
  it("a scene built again neither fetches nor parses a file that did not change; a changed one replaces the old", async () => {
    const made: Array<ReturnType<typeof fake>> = [];
    const load = vi.fn(async () => { const model = fake(); made.push(model); return model; });
    const cache = new ModelCache(load);
    const first = await cache.get("fern.glb", "v1");
    for (let i = 0; i < 3; i++) await cache.get("fern.glb", "v1");
    expect(load).toHaveBeenCalledTimes(1);
    // What a scene is handed, it may dispose: the cache keeps the objects.
    first.dispose();
    expect(made[0]!.disposed).toBe(0);
    await cache.get("fern.glb", "v2");
    expect(load.mock.calls).toEqual([["fern.glb", "v1"], ["fern.glb", "v2"]]);
    await settle();
    expect(made[0]!.disposed).toBe(1);
    await cache.get("lamp.glb", "v1");
    cache.keepOnly(new Set(["lamp.glb"]));
    await settle();
    expect([made[1]!.disposed, made[2]!.disposed]).toEqual([1, 0]);
    cache.clear();
    await settle();
    expect(made[2]!.disposed).toBe(1);
  });
  it("a load that failed is not kept: the next scene asks again", async () => {
    const load = vi.fn<(name: string, version: string) => Promise<LoadedModel>>().mockRejectedValueOnce(new Error("offline")).mockResolvedValue(fake());
    const cache = new ModelCache(load);
    await expect(cache.get("fern.glb", "v1")).rejects.toThrow("offline");
    await settle();
    await expect(cache.get("fern.glb", "v1")).resolves.toMatchObject({ triangles: 4 });
    expect(load).toHaveBeenCalledTimes(2);
  });
});
