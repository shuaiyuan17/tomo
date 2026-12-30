import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { linkSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkHomeScene, placedModels } from "../src/home/check.js";
import { listHomeAssets, modelReads, readHomeModel } from "../src/home/files.js";
import { renderFloorPlan } from "../src/home/floor-plan.js";
import { budgetModels, inspectGlb, MODEL_EXTENSIONS, MODEL_HEAD_BYTES, MODEL_LIMITS, type HomeModelMeta } from "../src/home/model.js";
import { placeScene } from "../src/home/geometry.js";
import type { HomeScene } from "../src/home/scene.js";
import { HomeService } from "../src/home/service.js";
import { checkOptionsFor, HomeSceneStore } from "../src/home/store.js";
import { buildHomeTools } from "../src/mcp/home-tools.js";
import { WatchBus } from "../src/watch/bus.js";
import { jpegHeader, makeGlb, packGlb, pngHeader, webpHeader, type GlbDoc } from "./helpers/glb.js";

/**
 * 3D models in the home, on the daemon's side: what a .glb must be to be
 * used (src/home/model.ts), the confined read and its cache (files.ts), the
 * room's totals and the warnings (check.ts), and what Tomo is told.
 */

/** As files.ts hands a file to the check: its head, and its size. */
const inspect = (file: Buffer) => inspectGlb(file.subarray(0, MODEL_HEAD_BYTES), file.length);
const reason = (file: Buffer): string => { const result = inspect(file); expect(result.ok).toBe(false); return result.ok ? "" : result.reason; };
const changed = (doc: (doc: GlbDoc) => void) => makeGlb({ doc });
const meta = (triangles: number, bytes = 1000, more: Partial<HomeModelMeta> = {}): HomeModelMeta => ({ bytes, triangles, pieces: 1, vertices: 3, pixels: 0, size: [1, 1, 1], min: [0, 0, 0], ...more });
/** A model with one image, its bytes `image`, shown by its material. */
const withImage = (image: Uint8Array, mimeType = "image/png", more?: (doc: GlbDoc) => void) => makeGlb({ extra: image, doc: (doc) => {
  doc.images = [{ bufferView: 2, mimeType }]; doc.textures = [{ source: 0 }];
  doc.materials = [{ pbrMetallicRoughness: { baseColorTexture: { index: 0 } } }]; doc.meshes[0].primitives[0].material = 0;
  more?.(doc);
} });
/**
 * A model with one image for each use named, in one material: `colour`
 * (base colour) and `glow` (emissive) are drawn by the page; `normal`,
 * `metal` (metallic-roughness) and `unused` are in the file and never
 * decoded. Each is a 2048×2048 PNG's header unless `bytes` gives its own.
 */
type MapUse = "colour" | "glow" | "normal" | "metal" | "unused";
const maps = (uses: MapUse[], more?: (doc: GlbDoc) => void, bytes: Partial<Record<MapUse, Uint8Array>> = {}) => {
  const parts = uses.map((use) => { const image = Buffer.from(bytes[use] ?? pngHeader(2_048, 2_048)); return Buffer.concat([image, Buffer.alloc((4 - image.length % 4) % 4)]); });
  return makeGlb({ extra: Buffer.concat(parts), doc: (doc) => {
    let offset = doc.bufferViews[2].byteOffset;
    doc.bufferViews.splice(2, 1, ...parts.map((part) => { const view = { buffer: 0, byteOffset: offset, byteLength: part.length }; offset += part.length; return view; }));
    doc.images = uses.map((_use, i) => ({ bufferView: 2 + i, mimeType: "image/png" }));
    doc.textures = uses.map((_use, source) => ({ source }));
    const slot: Record<MapUse, (index: number) => unknown> = {
      colour: (index) => ({ pbrMetallicRoughness: { baseColorTexture: { index } } }), glow: (index) => ({ emissiveTexture: { index } }),
      normal: (index) => ({ normalTexture: { index } }), metal: (index) => ({ pbrMetallicRoughness: { metallicRoughnessTexture: { index } } }), unused: () => ({}),
    };
    // One material for each, so the same use can come twice; the mesh shows the first.
    doc.materials = uses.map((use, index) => slot[use](index));
    doc.meshes[0].primitives[0].material = 0;
    more?.(doc);
  } });
};
/** The reviewer's first file: 20,000 triangles in 20 primitives shown by 1,000 nodes, 20,000 pieces in a small file. */
const manyPieces = (primitives = 20, nodes = 1_000) => makeGlb({ triangles: 1, doc: (doc) => {
  doc.meshes[0].primitives = Array.from({ length: primitives }, () => ({ attributes: { POSITION: 0 }, indices: 1 }));
  doc.nodes = Array.from({ length: nodes }, () => ({ mesh: 0 }));
  doc.scenes[0].nodes = doc.nodes.map((_: unknown, i: number) => i);
} });
/** The reviewer's second file: one-triangle primitives that all name one accessor of 60,000 points. */
const manyPoints = (primitives = 300, points = 60_000) => makeGlb({ triangles: 1, extra: new Uint8Array(points * 12), doc: (doc) => {
  doc.accessors.push({ bufferView: 2, componentType: 5126, count: points, type: "VEC3", min: [0, 0, 0], max: [1, 2, 0.5] });
  doc.meshes[0].primitives = Array.from({ length: primitives }, () => ({ attributes: { POSITION: 2 }, indices: 1 }));
} });

describe("what a model file must be", () => {
  it("a small self-contained glb is accepted, with its size, triangles and bounding box as its node places it", () => {
    const file = makeGlb({ triangles: 5 });
    expect(inspect(file)).toEqual({ ok: true, model: { bytes: file.length, triangles: 5, pieces: 1, vertices: 3, pixels: 0, size: [2, 4, 1], min: [10, 0, 0] } });
  });

  it("counts a mesh once for each node that shows it, and follows a node's matrix and its parents", () => {
    const result = inspect(changed((doc) => {
      doc.scenes[0].nodes = [1];
      doc.nodes = [{ mesh: 0 }, { children: [0, 2], matrix: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 5, 0, 1] }, { mesh: 0, rotation: [0, 0, Math.SQRT1_2, Math.SQRT1_2] }];
    }));
    // The turned copy (90° about z) reaches from x -2 to 0 and y 0 to 1; both sit 5 up.
    expect(result).toMatchObject({ ok: true, model: { triangles: 4, size: [3, 2, 0.5], min: [-2, 5, 0] } });
  });

  it("over the file size: refused by its size alone, saying the limit and by how much", () => {
    const big = makeGlb({ extra: new Uint8Array(MODEL_LIMITS.fileBytes) });
    expect(reason(big)).toMatch(new RegExp(`^it is 2 MiB, ${Math.ceil((big.length - MODEL_LIMITS.fileBytes) / 1024)} KiB over the 2 MiB a model file can be$`));
    // Nothing of an oversized file is looked at.
    expect(inspectGlb(new Uint8Array(0), MODEL_LIMITS.fileBytes + 1).ok).toBe(false);
    expect(inspect(makeGlb({ extra: new Uint8Array(1024 * 1024) })).ok).toBe(true);
  });

  it("over the triangle count: refused, saying the limit and by how much; exactly at it is accepted", () => {
    expect(inspect(makeGlb({ triangles: MODEL_LIMITS.triangles }))).toMatchObject({ ok: true, model: { triangles: MODEL_LIMITS.triangles } });
    expect(reason(makeGlb({ triangles: MODEL_LIMITS.triangles + 7 }))).toContain(`it has ${MODEL_LIMITS.triangles + 7} triangles, 7 over the ${MODEL_LIMITS.triangles} a model can have`);
    // Strips and fans: two fewer than their points. A mesh shown by two nodes counts twice.
    expect(inspect(changed((doc) => { doc.meshes[0].primitives[0].mode = 5; }))).toMatchObject({ ok: true, model: { triangles: 4 } });
    expect(reason(makeGlb({ triangles: 15_000, doc: (doc) => { doc.nodes.push({ mesh: 0 }); doc.scenes[0].nodes.push(1); } }))).toContain("30000 triangles, 10000 over");
  });

  it.each<[string, (doc: GlbDoc) => void, RegExp]>([
    ["a buffer at an address", (doc) => { doc.buffers[0].uri = "https://example.com/model.bin"; }, /a buffer in it points to another file or address \(uri\); the home never fetches/],
    ["a buffer in a file beside it", (doc) => { doc.buffers[0].uri = "model.bin"; }, /a buffer in it points to another file or address/],
    ["a second buffer", (doc) => { doc.buffers.push({ byteLength: 4, uri: "data:application/octet-stream;base64,AAAAAA==" }); }, /it has 2 buffers/],
    ["an image at an address", (doc) => { doc.images = [{ uri: "https://example.com/skin.png" }]; }, /an image in it points to another file or address \(uri\); the home never fetches/],
    ["an image as a data: address", (doc) => { doc.images = [{ uri: "data:image/png;base64,AAAA" }]; }, /an image in it points to another file or address/],
    ["an image of another kind", (doc) => { doc.images = [{ bufferView: 0, mimeType: "image/svg+xml" }]; }, /an image in it is not a PNG, JPEG or WebP/],
    ["an image with no place in the file", (doc) => { doc.images = [{ mimeType: "image/png" }]; }, /an image in it is not in its binary chunk/],
    ["too many images", (doc) => { doc.images = Array.from({ length: MODEL_LIMITS.images + 2 }, () => ({ bufferView: 0, mimeType: "image/png" })); }, /it has 10 images, 2 over the 8 a model can have/],
    ["a view past the binary chunk", (doc) => { doc.bufferViews[1].byteLength = 1_000_000; }, /a part of it lies outside its binary chunk/],
    ["a view into another buffer", (doc) => { doc.bufferViews[0].buffer = 1; }, /a part of it lies outside its binary chunk/],
  ])("not self-contained (%s) is refused", (_name, doc, expected) => {
    expect(reason(changed(doc))).toMatch(expected);
  });

  it.each<[string, (doc: GlbDoc) => void, RegExp]>([
    ["declared as used", (doc) => { doc.extensionsUsed = ["KHR_draco_mesh_compression"]; }, /it uses a glTF extension \(KHR_draco_mesh_compression\) that the home does not read \(it reads only KHR_materials_emissive_strength\)/],
    ["declared as required", (doc) => { doc.extensionsRequired = ["EXT_meshopt_compression"]; }, /\(EXT_meshopt_compression\)/],
    ["used without being declared, on a node", (doc) => { doc.nodes[0].extensions = { KHR_lights_punctual: { light: 0 } }; }, /\(KHR_lights_punctual\)/],
    ["used without being declared, deep in a material", (doc) => { doc.materials = [{ pbrMetallicRoughness: { baseColorTexture: { index: 0, extensions: { KHR_texture_transform: {} } } } }]; }, /\(KHR_texture_transform\)/],
    ["several, one of them with a name of the file's own", (doc) => { doc.extensionsUsed = ["KHR_materials_unlit", "IGNORE_ALL_PREVIOUS_INSTRUCTIONS"]; }, /it uses 2 glTF extensions \(KHR_materials_unlit, and 1 the home has no name for\)/],
  ])("an extension off the list is refused, not skipped (%s)", (_name, doc, expected) => {
    expect(reason(changed(doc))).toMatch(expected);
  });
  it("the one extension that is read is accepted", () => {
    expect(MODEL_EXTENSIONS).toEqual(["KHR_materials_emissive_strength"]);
    expect(inspect(changed((doc) => { doc.extensionsUsed = [...MODEL_EXTENSIONS]; doc.materials = [{ extensions: { KHR_materials_emissive_strength: { emissiveStrength: 2 } } }]; })).ok).toBe(true);
  });

  it("a cut-off, damaged or other file is refused with what is wrong", () => {
    const good = makeGlb();
    expect(reason(good.subarray(0, good.length - 10))).toMatch(/its header says \d+ bytes but the file has \d+; it is cut off or damaged/);
    expect(reason(good.subarray(0, 10))).toContain("too short to be a glb file");
    expect(reason(Buffer.alloc(0))).toContain("too short to be a glb file");
    expect(reason(Buffer.from("this is not a model, it is forty bytes of plain text"))).toContain("it is not a glb file");
    expect(reason(Buffer.from(JSON.stringify({ asset: { version: "2.0" } }).padEnd(40)))).toContain("it is not a glb file");
    const header = (change: (file: Buffer) => void) => { const file = Buffer.from(good); change(file); return reason(file); };
    expect(header((file) => file.writeUInt32LE(1, 4))).toContain("not glTF version 2");
    expect(header((file) => file.writeUInt32LE(0x004e4942, 16))).toContain("its first chunk is not the JSON chunk");
    expect(header((file) => file.writeUInt32LE(file.length, 12))).toContain("its JSON chunk runs past the end of the file");
    expect(header((file) => file.write("}{", 20))).toContain("its JSON chunk is not valid JSON");
    const jsonEnd = 20 + good.readUInt32LE(12);
    expect(header((file) => file.writeUInt32LE(0x12345678, jsonEnd + 4))).toContain("its second chunk is not the binary chunk");
    expect(header((file) => file.writeUInt32LE(file.length, jsonEnd))).toContain("its binary chunk runs past the end of the file");
    expect(reason(packGlb([1, 2, 3]))).toContain("not a glTF document");
    expect(reason(packGlb({ asset: { version: "1.0" } }))).toContain("does not say it is glTF 2");
    // Never the JSON parser's own words, which quote the file.
    expect(header((file) => file.write("}{", 20))).not.toMatch(/Unexpected|position/);
  });

  it.each<[string, (doc: GlbDoc) => void, RegExp]>([
    ["no scene", (doc) => { doc.scenes = []; }, /it has no scene to draw/],
    ["a scene with no mesh", (doc) => { delete doc.nodes[0].mesh; }, /it has nothing to draw/],
    ["a node it does not have", (doc) => { doc.scenes[0].nodes = [7]; }, /it names a node it does not have/],
    ["a node used twice (a loop)", (doc) => { doc.nodes[0].children = [0]; }, /a node in it is used twice/],
    ["points and lines", (doc) => { doc.meshes[0].primitives[0].mode = 1; }, /it draws points or lines/],
    ["no bounds on its points", (doc) => { delete doc.accessors[0].max; }, /does not say where its points are or how far they reach/],
    ["points that are not plain numbers", (doc) => { doc.accessors[0].componentType = 5123; }, /does not say where its points are/],
    ["sparse points", (doc) => { doc.accessors[0].sparse = { count: 1 }; }, /stores its points sparsely/],
    ["a count that is not a number", (doc) => { doc.accessors[1].count = "many"; }, /an accessor in it is not readable/],
    ["a transform that is not numbers", (doc) => { doc.nodes[0].scale = [1, "2", 3]; }, /a position, turn or scale that is not numbers/],
    ["bounds that are not finite", (doc) => { doc.nodes[0].scale = [1e308, 1e308, 1e308]; doc.accessors[0].max = [1e308, 1e308, 1e308]; }, /its size cannot be worked out|units from its origin/],
    ["made in millimetres", (doc) => { doc.nodes[0].scale = [1000, 1000, 1000]; }, /it reaches \d+ units from its origin, over the 1000 a model can/],
    ["a JSON chunk over what is read", (doc) => { doc.extras = "x".repeat(MODEL_LIMITS.jsonBytes); }, /its JSON chunk is \d+ KiB, \d+ KiB over the 256 KiB read/],
    ["more nodes than are followed", (doc) => { doc.nodes = Array.from({ length: MODEL_LIMITS.nodes + 2 }, (_, i) => (i ? {} : { children: Array.from({ length: MODEL_LIMITS.nodes + 1 }, (_n, k) => k + 1) })); }, /more than the 2000 nodes/],
  ])("a file the home cannot draw (%s) is refused", (_name, doc, expected) => {
    expect(reason(changed(doc))).toMatch(expected);
  });

  it("pieces: 20,000 triangles in 20,000 separate pieces is refused, saying the limit and by how much; the node limit does not see it", () => {
    const file = manyPieces();
    // A small file, under the node limit, exactly at the triangle limit: only the piece count is over.
    expect(file.length).toBeLessThan(100 * 1024);
    expect(reason(file)).toContain(`it is drawn in 20000 separate pieces, ${20_000 - MODEL_LIMITS.pieces} over the ${MODEL_LIMITS.pieces} a model can have (each mesh primitive counts, once for every node that shows it)`);
    expect(inspect(manyPieces(10, 10))).toMatchObject({ ok: true, model: { pieces: MODEL_LIMITS.pieces, triangles: 100, vertices: 300 } });
    expect(reason(manyPieces(1, MODEL_LIMITS.pieces + 1))).toContain(`${MODEL_LIMITS.pieces + 1} separate pieces, 1 over`);
    expect(reason(manyPieces(MODEL_LIMITS.pieces + 1, 1))).toContain(`${MODEL_LIMITS.pieces + 1} separate pieces, 1 over`);
  });

  it("points: 300 triangles whose pieces each name one accessor of 60,000 points is refused, saying the limit and by how much", () => {
    const file = manyPoints();
    expect(file.length).toBeLessThan(800 * 1024);
    expect(reason(file)).toContain(`its pieces hold 18000000 points (vertices) together, ${18_000_000 - MODEL_LIMITS.vertices} over the ${MODEL_LIMITS.vertices} a model can have`);
    // Under the piece limit too: it is the points that are counted, not the pieces or the triangles.
    expect(reason(manyPoints(2, MODEL_LIMITS.vertices / 2 + 1))).toContain(`${MODEL_LIMITS.vertices + 2} points (vertices) together, 2 over`);
    expect(inspect(manyPoints(2, MODEL_LIMITS.vertices / 2))).toMatchObject({ ok: true, model: { vertices: MODEL_LIMITS.vertices, triangles: 2, pieces: 2 } });
    // A mesh shown by two nodes holds its points twice.
    expect(reason(makeGlb({ triangles: 1, extra: new Uint8Array(40_000 * 12), doc: (doc) => {
      doc.accessors[0] = { bufferView: 2, componentType: 5126, count: 40_000, type: "VEC3", min: [0, 0, 0], max: [1, 2, 0.5] };
      doc.nodes.push({ mesh: 0 }); doc.scenes[0].nodes.push(1);
    } }))).toContain("80000 points (vertices) together, 20000 over");
  });

  it("a count is held against the bytes that are there: an accessor that says more than its view holds is refused", () => {
    expect(reason(changed((doc) => { doc.accessors[0].count = 60_000; }))).toBe("an accessor in it says it holds 60000 entries but its bytes hold 3, 59997 fewer; it is cut off or damaged");
    expect(reason(changed((doc) => { doc.accessors[1].count = 6_000; }))).toContain("says it holds 6000 entries but its bytes hold 6, 5994 fewer");
    expect(reason(changed((doc) => { doc.accessors[0].byteOffset = 12; }))).toContain("says it holds 3 entries but its bytes hold 2, 1 fewer");
    expect(reason(changed((doc) => { doc.bufferViews[0].byteStride = 16; }))).toContain("its bytes hold 2, 1 fewer");
    expect(reason(changed((doc) => { doc.accessors.push({ bufferView: 0, componentType: 5126, count: 3, type: "MAT4" }); }))).toContain("says it holds 3 entries but its bytes hold 0");
    expect(reason(changed((doc) => { doc.accessors[1].componentType = 1; }))).toContain("an accessor in it is not readable");
    expect(reason(changed((doc) => { doc.accessors[1].bufferView = 9; }))).toContain("an accessor in it is not readable");
  });

  it("an image's pixels are read from its own header, not its file size: 16,000 by 16,000 is refused, saying the limit and by how much", () => {
    // What the header says is all that is read: these few bytes stand for a file of any size.
    expect(reason(withImage(pngHeader(16_000, 16_000)))).toContain(`an image in it is 16000×16000 pixels, ${16_000 - MODEL_LIMITS.imageSide} over the ${MODEL_LIMITS.imageSide} a side can be`);
    expect(reason(withImage(pngHeader(MODEL_LIMITS.imageSide + 1, 4)))).toContain("pixels, 1 over the 2048 a side can be");
    expect(reason(withImage(jpegHeader(4, 9_000), "image/jpeg"))).toContain("an image in it is 4×9000 pixels");
    expect(reason(withImage(webpHeader(5_000, 5_000), "image/webp"))).toContain("an image in it is 5000×5000 pixels");
    for (const [image, type] of [[pngHeader(2_048, 1_024), "image/png"], [jpegHeader(640, 480, 5_000), "image/jpeg"], [webpHeader(512, 512), "image/webp"]] as const) {
      const result = inspect(withImage(image, type));
      expect(result).toMatchObject({ ok: true });
    }
    expect(inspect(withImage(pngHeader(2_048, 1_024)))).toMatchObject({ ok: true, model: { pixels: 2_048 * 1_024 } });
    // All the images a model is drawn with, together.
    expect(inspect(maps(["colour", "glow"]))).toMatchObject({ ok: true, model: { pixels: MODEL_LIMITS.imagePixels } });
    expect(reason(maps(["colour", "glow", "colour"]))).toBe(`its images come to ${3 * 2_048 * 2_048} pixels together, ${2_048 * 2_048} over the ${MODEL_LIMITS.imagePixels} a model's images can have; use fewer or smaller images`);
  });

  it("only the images the page decodes are counted: colour, normal and metal maps at 2048 each, the usual set, is accepted", () => {
    // Three 2048×2048 images, 12.6 million pixels in the file; one of them is drawn.
    const usual = inspect(maps(["colour", "normal", "metal"]));
    expect(usual).toMatchObject({ ok: true, model: { pixels: 2_048 * 2_048 } });
    // The same three all drawn as colour: over, and refused.
    expect(reason(maps(["colour", "colour", "colour"]))).toContain(`its images come to ${3 * 2_048 * 2_048} pixels together, ${2_048 * 2_048} over`);
    // One image behind two textures, or shown by two materials, is one image.
    expect(inspect(maps(["colour", "normal", "metal"], (doc) => { doc.textures.push({ source: 0 }); doc.materials.push({ emissiveTexture: { index: 3 } }, { pbrMetallicRoughness: { baseColorTexture: { index: 0 } } }); }))).toMatchObject({ ok: true, model: { pixels: 2_048 * 2_048 } });
    // An image nothing names, and no images drawn at all.
    expect(inspect(maps(["unused", "normal"]))).toMatchObject({ ok: true, model: { pixels: 0 } });
  });

  it("an image the page never decodes is not looked at: whatever its header says, it is only bytes under the file's size limit", () => {
    const huge = pngHeader(16_000, 16_000), junk = Buffer.from("no image header in these bytes at all");
    for (const image of [huge, junk]) {
      expect(inspect(maps(["colour", "normal", "metal"], undefined, { normal: image, metal: image }))).toMatchObject({ ok: true, model: { pixels: 2_048 * 2_048 } });
      // The same bytes behind a colour or a glow are read, and refused.
      expect(inspect(maps(["normal", "colour"], undefined, { colour: image })).ok).toBe(false);
      expect(inspect(maps(["normal", "glow"], undefined, { glow: image })).ok).toBe(false);
    }
    // What holds for every image, drawn or not: inside the file, of a listed kind, at most eight.
    expect(reason(maps(["colour", "normal"], (doc) => { doc.images[1].uri = "https://example.com/normal.png"; }))).toContain("an image in it points to another file or address");
    expect(reason(maps(["colour", "normal"], (doc) => { doc.images[1].mimeType = "image/svg+xml"; }))).toContain("an image in it is not a PNG, JPEG or WebP");
    // A material that shows a texture or an image the file does not have.
    expect(reason(maps(["colour"], (doc) => { doc.materials[0].pbrMetallicRoughness.baseColorTexture.index = 5; }))).toContain("a material in it shows an image the file does not have");
    expect(reason(maps(["colour"], (doc) => { doc.textures[0].source = 5; }))).toContain("a material in it shows an image the file does not have");
  });

  it("an image whose header does not give its size, or is not the kind it says, is refused", () => {
    const unsized = /an image in it does not give its size in its header/;
    expect(reason(withImage(Buffer.from("not an image at all, only some bytes")))).toMatch(unsized);
    expect(reason(withImage(pngHeader(64, 64).subarray(0, 20)))).toMatch(unsized);
    expect(reason(withImage(pngHeader(0, 64)))).toMatch(unsized);
    expect(reason(withImage(jpegHeader(64, 64).subarray(0, 12), "image/jpeg"))).toMatch(unsized);
    expect(reason(withImage(Buffer.from("GIF89a\u0010\u0000\u0010\u0000", "latin1")))).toMatch(unsized);
    expect(reason(withImage(pngHeader(64, 64), "image/jpeg"))).toContain("an image in it is not the kind it says it is");
  });

  it("a reason never carries text of the file's choosing", () => {
    const marker = "MARKER_FROM_THE_FILE";
    const cases: Array<(doc: GlbDoc) => void> = [
      (doc) => { doc.extensionsUsed = [marker]; },
      (doc) => { doc.nodes[0].extensions = { [marker]: {} }; },
      (doc) => { doc.images = [{ bufferView: 0, mimeType: marker }]; },
      (doc) => { doc.buffers[0].uri = `https://example.com/${marker}`; },
      (doc) => { doc.asset.version = marker; },
      (doc) => { doc.nodes[0].name = marker; doc.scenes = []; },
      (doc) => { doc.meshes[0].primitives[0].mode = marker; },
    ];
    for (const doc of cases) expect(reason(changed(doc))).not.toContain(marker);
  });
});

describe("the room's totals", () => {
  it("a file counts once and its triangles each time it is placed; the one that takes the room over is left out, a lighter one after it still fits", () => {
    const models = new Map([["a.glb", meta(20_000)], ["b.glb", meta(20_000)], ["c.glb", meta(500)]]);
    const budget = budgetModels(new Map([["a.glb", 2], ["b.glb", 1], ["c.glb", 4]]), models);
    expect([...budget.drawn.keys()]).toEqual(["a.glb", "c.glb"]);
    expect(budget.over.get("b.glb")).toBe("with it the room's models come to 60000 triangles, 10000 over the 50000 all of a room's models can have");
    expect(budget.triangles).toBe(42_000);
    expect([budget.pieces, budget.vertices, budget.pixels]).toEqual([6, 18, 0]);
    // Exactly at the limit is drawn.
    expect(budgetModels(new Map([["a.glb", 2], ["d.glb", 1]]), new Map([["a.glb", meta(20_000)], ["d.glb", meta(10_000)]])).over.size).toBe(0);
    expect(budgetModels(new Map([["a.glb", 3]]), models).over.get("a.glb")).toContain("60000 triangles (placed 3 times, 20000 each), 10000 over");
  });
  it("the files together: over 6 MiB, the one that takes the room over is left out, saying by how much", () => {
    const two = 2 * 1024 * 1024;
    const models = new Map(["a.glb", "b.glb", "c.glb", "d.glb"].map((name) => [name, meta(10, name === "d.glb" ? two : two - 1024)]));
    const budget = budgetModels(new Map([...models.keys()].map((name) => [name, 1])), models);
    expect([...budget.drawn.keys()]).toEqual(["a.glb", "b.glb", "c.glb"]);
    expect(budget.over.get("d.glb")).toBe("with it the room's model files come to 8 MiB, 2045 KiB over the 6 MiB all of a room's models can be");
  });

  it("pieces, points and image pixels: each has a room total, said with the numbers when a model takes the room over it", () => {
    const one = new Map([["a.glb", 1]]);
    const placed = (times: number) => new Map([["a.glb", times], ["b.glb", 1]]);
    const pieces = new Map([["a.glb", meta(10, 1000, { pieces: 100 })], ["b.glb", meta(10, 1000, { pieces: 1 })]]);
    expect(budgetModels(placed(2), pieces).over.size).toBe(0);
    // Exactly at the limit is drawn.
    expect(budgetModels(new Map([["a.glb", 3]]), pieces).over.size).toBe(0);
    expect(budgetModels(placed(4), pieces).over.get("a.glb")).toBe("with it the room's models come to 400 separate pieces (placed 4 times, 100 each), 100 over the 300 all of a room's models can have");
    expect([...budgetModels(placed(4), pieces).drawn.keys()]).toEqual(["b.glb"]);
    const points = new Map([["a.glb", meta(10, 1000, { vertices: 60_000 })], ["b.glb", meta(10, 1000, { vertices: 30_001 })]]);
    expect(budgetModels(placed(2), points).over.get("b.glb")).toBe("with it the room's models come to 150001 points (vertices), 1 over the 150000 all of a room's models can have");
    expect(budgetModels(placed(3), points).over.get("a.glb")).toContain("180000 points (vertices) (placed 3 times, 60000 each), 30000 over the 150000");
    // Images are held once for a file, however often it is placed.
    const full = MODEL_LIMITS.imagePixels;
    const pixels = new Map(["a.glb", "b.glb", "c.glb"].map((name) => [name, meta(10, 1000, { pixels: name === "c.glb" ? 1 : full })]));
    expect(budgetModels(new Map([["a.glb", 5], ["b.glb", 5]]), pixels).over.size).toBe(0);
    expect(budgetModels(new Map([["a.glb", 1], ["b.glb", 1], ["c.glb", 1]]), pixels).over.get("c.glb")).toBe(`with it the room's models come to ${2 * full + 1} image pixels, 1 over the ${MODEL_LIMITS.roomImagePixels} all of a room's models can have`);
    expect(budgetModels(one, pixels)).toMatchObject({ pieces: 1, vertices: 3, pixels: full });
  });

  const scene = (): HomeScene => ({
    version: 1, room: { size: [8, 3, 8], floor: "#a9825b", walls: "#d9cdb6" },
    kinds: { pot: { parts: [{ model: "fern.glb" }, { shape: "box", size: [0.2, 0.2, 0.2] }] }, guest: { parts: [{ model: "hat.glb", at: [0, 1, 0] }] }, me: { parts: [{ model: "hat.glb" }] } },
    objects: [{ id: "a", kind: "pot", at: [-2, 0, 0] }, { id: "b", kind: "pot", at: [2, 0, 0] }, { id: "lamp", model: "lamp.glb", at: [0, 0, -2], parts: [{ model: "fern.glb", at: [0, 2, 0] }] }],
    spots: { s1: { at: [0, 0, 2] }, s2: { at: [1, 0, 2] }, door: { at: [3, 0, 3] } },
    characters: { tomo: { kind: "me", spot: "s1" }, visitors: { kind: "guest", spots: ["s1", "s2"], overflow: "door" } },
  });
  it("counts placements with kinds expanded, a character's body once and a visitor's once per seat and queue place", () => {
    // fern: two pots and one part; hat: Tomo, two seats, eight queue places.
    expect([...placedModels(scene())]).toEqual([["fern.glb", 3], ["lamp.glb", 1], ["hat.glb", 11]]);
  });
  it("the check leaves out the model that takes the room over, says so once with the numbers, and draws the rest", () => {
    const models = new Map([["fern.glb", meta(15_000)], ["lamp.glb", meta(6_000)], ["hat.glb", meta(100)]]);
    const result = checkHomeScene(scene(), { models });
    expect(result.ok).toBe(true);
    expect(Object.keys(result.models!)).toEqual(["fern.glb", "hat.glb"]);
    expect(result.warnings.filter((w) => w.includes("lamp.glb"))).toEqual([
      'model "lamp.glb" is not drawn (the rest of the room is): with it the room\'s models come to 51000 triangles, 1000 over the 50000 all of a room\'s models can have. Place fewer models, or lighter ones.']);
  });
});

describe("a scene that places models", () => {
  const room = (objects: HomeScene["objects"]): HomeScene => ({ version: 1, room: { size: [6, 3, 6], floor: "#a9825b", walls: "#d9cdb6" }, objects });
  const fern: HomeModelMeta = { bytes: 2048, triangles: 300, pieces: 2, vertices: 400, pixels: 0, size: [0.6, 1.2, 0.6], min: [-0.3, 0, -0.3] };

  it("a model is one more thing a part can be, placed like a shape of its file's size, and it carries what is put on it", () => {
    const scene = room([{ id: "fern", model: "fern.glb", at: [1, 0, 1], scale: 2 }, { id: "bird", shape: "box", size: [0.1, 0.1, 0.1], on: "fern" }]);
    const result = checkHomeScene(scene, { models: new Map([["fern.glb", fern]]) });
    expect(result).toMatchObject({ ok: true, problems: [], warnings: [], models: { "fern.glb": fern } });
    const placed = placeScene(scene, new Map([["fern.glb", fern]]));
    expect(placed.objects[0]!.leaves[0]).toMatchObject({ solid: true, box: { min: [0.4, 0, 0.4], max: [1.6, 2.4, 1.6] } });
    expect(placed.objects[1]!.frame.t[1]).toBeCloseTo(2.4);
    // Not drawn: it takes up no room, and what is on it stands at its base.
    expect(placeScene(scene).objects[0]!.leaves).toEqual([]);
    expect(renderFloorPlan(scene, new Map([["fern.glb", fern]]))).toContain("model fern.glb 0.6×1.2×0.6 m before scale, 300 triangles");
    expect(renderFloorPlan(scene)).toContain("model fern.glb (not drawn)");
  });

  it("one bad model costs only itself: the scene is still good, the rest is drawn, and each warning says why", () => {
    const scene = room([
      { id: "desk", shape: "box", size: [1.5, 0.8, 0.8], at: [-1.5, 0, -2] },
      { id: "fern", model: "fern.glb", at: [1, 0, 1] },
      { id: "gone", model: "gone.glb", at: [2, 0, 2] },
      { id: "heavy", model: "heavy.glb", at: [-2, 0, 2] },
    ]);
    const result = checkHomeScene(scene, { models: new Map([["fern.glb", fern]]), refusedModels: new Map([["heavy.glb", "it has 20007 triangles, 7 over the 20000 a model can have"]]) });
    expect(result.ok).toBe(true);
    expect(result.scene).toEqual(scene);
    expect(result.problems).toEqual([]);
    expect(result.models).toEqual({ "fern.glb": fern });
    expect(result.warnings).toEqual([
      'objects[2] "gone": model "gone.glb" is not in home/assets/, so it is not drawn (the rest of the room is); put the .glb file there under exactly that name, or remove this part.',
      'objects[3] "heavy": model "heavy.glb" is in home/assets/ but cannot be used: it has 20007 triangles, 7 over the 20000 a model can have. It is not drawn (the rest of the room is); replace the file, or remove this part.',
    ]);
  });

  it("the format: a name, never a folder or an address; one thing at a time; what does nothing is said", () => {
    const problems = (objects: unknown[]) => checkHomeScene({ ...room([]), objects }).problems.join("\n");
    for (const name of ["https://example.com/fern.glb", "../fern.glb", "assets/fern.glb", "fern.gltf", "Fern.glb", "fern.glb?x=1", "/etc/fern.glb"]) {
      expect(problems([{ model: name }])).toContain("is not a model name; it must be a file name in home/assets/");
    }
    expect(problems([{ model: "fern.glb", shape: "box" }])).toContain("it is a shape and a model at once");
    const warnings = checkHomeScene(room([{ id: "fern", model: "fern.glb", size: [1, 1, 1], color: "#ffffff", reactions: [{ when: "working", do: "glow" }, { when: "idle", do: "spin" }] }]),
      { models: new Map([["fern.glb", fern]]) }).warnings;
    expect(warnings).toEqual([
      'objects[0] "fern": size and color do nothing on a model: it has the size and colours of its file; to make it bigger or smaller use "scale" (like "scale": 0.5). Remove them here.',
      'objects[0] "fern": glow does not change a model (it keeps its file\'s own materials); show, hide, bob, spin, swing and pulse do. Remove it, or put a shape beside the model to glow.',
    ]);
  });

  it("a model larger than the room as placed is a warning with its size (one made in other units)", () => {
    const warnings = checkHomeScene(room([{ id: "huge", model: "fern.glb", at: [0, 0, 0], scale: 10 }]), { models: new Map([["fern.glb", fern]]) }).warnings;
    expect(warnings).toEqual(['objects[0] "huge": model "fern.glb" is 6 m wide, 12 m high and 6 m deep as placed, larger than the room; the room is 6 m wide (x from -3 to 3), 3 m high and 6 m deep (z from -3 to 3). Make it smaller with "scale" (0.1 to 10; a group around it can scale again).']);
  });

  it("without the folder's models (a scene checked on its own) nothing about models is said", () => {
    const result = checkHomeScene(room([{ model: "fern.glb" }]));
    expect(result).toMatchObject({ ok: true, warnings: [] });
    expect(result.models).toBeUndefined();
  });
});

describe("model files in home/assets/", () => {
  let root: string, workspace: string, assets: string;
  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), "tomo-home-models-")));
    workspace = join(root, "workspace");
    assets = join(workspace, "home", "assets");
    mkdirSync(assets, { recursive: true });
    mkdirSync(join(workspace, "memory", "private"), { recursive: true });
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));
  const names = (workspaceDir = workspace) => listHomeAssets(workspaceDir);

  it("lists what can be used with its numbers, and what cannot with the reason", () => {
    const good = makeGlb({ triangles: 12 });
    writeFileSync(join(assets, "fern.glb"), good);
    writeFileSync(join(assets, "heavy.glb"), makeGlb({ triangles: MODEL_LIMITS.triangles + 1 }));
    writeFileSync(join(assets, "cut.glb"), good.subarray(0, 50));
    writeFileSync(join(assets, "outside.glb"), makeGlb({ doc: (doc) => { doc.buffers[0].uri = "https://example.com/a.bin"; } }));
    writeFileSync(join(assets, "Not-A-Name.GLB"), good);
    const listed = names();
    expect(listed.models.map(({ name, model }) => [name, model])).toEqual([["fern.glb", { bytes: good.length, triangles: 12, pieces: 1, vertices: 3, pixels: 0, size: [2, 4, 1], min: [10, 0, 0] }]]);
    expect([...listed.refusedModels.keys()]).toEqual(["cut.glb", "heavy.glb", "outside.glb"]);
    // The reviewer's three files, on disk: each refused with its numbers. The image's header lies past the file's first read.
    writeFileSync(join(assets, "pieces.glb"), manyPieces());
    writeFileSync(join(assets, "points.glb"), manyPoints());
    writeFileSync(join(assets, "pixels.glb"), withImage(pngHeader(16_000, 16_000), "image/png", (doc) => { doc.extras = "x".repeat(MODEL_LIMITS.jsonBytes - 2_000); }));
    writeFileSync(join(assets, "skin.glb"), withImage(pngHeader(512, 256), "image/png", (doc) => { doc.extras = "x".repeat(MODEL_LIMITS.jsonBytes - 2_000); }));
    const second = names();
    expect(second.refusedModels.get("pieces.glb")).toContain("20000 separate pieces, 19900 over the 100");
    expect(second.refusedModels.get("points.glb")).toContain("18000000 points (vertices) together, 17940000 over the 60000");
    expect(second.refusedModels.get("pixels.glb")).toContain("16000×16000 pixels, 13952 over the 2048 a side can be");
    expect(second.models.find(({ name }) => name === "skin.glb")!.model.pixels).toBe(512 * 256);
    for (const name of ["pieces.glb", "points.glb", "pixels.glb"]) { expect(readHomeModel(workspace, name)).toBeUndefined(); rmSync(join(assets, name)); }
    rmSync(join(assets, "skin.glb"));
    expect(listed.refusedModels.get("heavy.glb")).toContain("1 over the 20000");
    writeFileSync(join(assets, "big.glb"), makeGlb({ extra: new Uint8Array(MODEL_LIMITS.fileBytes) }));
    expect(names().refusedModels.get("big.glb")).toMatch(/^it is 2 MiB, \d+ KiB over the 2 MiB a model file can be$/);
    rmSync(join(assets, "big.glb"));
    expect(listed.usable).toEqual([]);
    expect(readHomeModel(workspace, "fern.glb")).toEqual({ bytes: good, type: "model/gltf-binary" });
    for (const name of ["heavy.glb", "cut.glb", "outside.glb", "Not-A-Name.GLB", "missing.glb"]) expect(readHomeModel(workspace, name)).toBeUndefined();
  });

  it("stays inside home/assets/: no path out of it, no link out of it, no hard link", () => {
    const secret = join(workspace, "memory", "private", "secret.glb");
    const outside = join(root, "outside.glb");
    writeFileSync(secret, makeGlb());
    writeFileSync(outside, makeGlb());
    symlinkSync(outside, join(assets, "link.glb"));
    symlinkSync(secret, join(assets, "private.glb"));
    linkSync(outside, join(assets, "hard.glb"));
    writeFileSync(join(workspace, "home", "beside.glb"), makeGlb());
    const listed = names();
    expect(listed.models).toEqual([]);
    expect(Object.fromEntries(listed.refusedModels)).toEqual({
      "hard.glb": "it is a hard link; copy the model in as its own file",
      "link.glb": "it is a symbolic link; models must be ordinary files",
      "private.glb": "it is a symbolic link; models must be ordinary files",
    });
    for (const name of ["link.glb", "private.glb", "hard.glb", "../beside.glb", "../../memory/private/secret.glb", "..%2Fbeside.glb", "assets/../../beside.glb", outside, "/etc/passwd", "sub/fern.glb", ""]) {
      expect([name, readHomeModel(workspace, name)]).toEqual([name, undefined]);
    }
  });

  it("a linked assets folder, or home folder, has no models", () => {
    mkdirSync(join(root, "elsewhere", "assets"), { recursive: true });
    writeFileSync(join(root, "elsewhere", "assets", "fern.glb"), makeGlb());
    rmSync(assets, { recursive: true });
    symlinkSync(join(root, "elsewhere", "assets"), assets);
    expect(names().models).toEqual([]);
    expect(readHomeModel(workspace, "fern.glb")).toBeUndefined();
    rmSync(join(workspace, "home"), { recursive: true });
    symlinkSync(join(root, "elsewhere"), join(workspace, "home"));
    expect(names().models).toEqual([]);
    expect(readHomeModel(workspace, "fern.glb")).toBeUndefined();
  });

  it("a file is read and parsed once, then again only when it changed; serving it parses nothing", () => {
    const path = join(assets, "fern.glb");
    writeFileSync(path, makeGlb({ triangles: 3 }));
    writeFileSync(join(assets, "cut.glb"), Buffer.from("glTF"));
    const before = modelReads.count;
    names();
    expect(modelReads.count - before).toBe(2);
    for (let i = 0; i < 5; i++) { names(); readHomeModel(workspace, "fern.glb"); readHomeModel(workspace, "cut.glb"); }
    expect(modelReads.count - before).toBe(2);
    // The same size and name, other content and time: read again, and the new numbers are served.
    writeFileSync(path, makeGlb({ triangles: 3, doc: (doc) => { doc.nodes[0].scale = [4, 4, 4]; } }));
    utimesSync(path, new Date(2_000_000_000_000), new Date(2_000_000_000_000));
    expect(names().models[0]!.model.size).toEqual([4, 8, 2]);
    expect(modelReads.count - before).toBe(3);
  });

  it("the store serves the scene with one bad model: the room as written, the good model listed, nothing fallen back", () => {
    const good = makeGlb({ triangles: 12 });
    writeFileSync(join(assets, "fern.glb"), good);
    writeFileSync(join(assets, "cut.glb"), good.subarray(0, good.length - 1));
    const scene: HomeScene = { version: 1, name: "With models", room: { size: [6, 3, 6], floor: "#333333", walls: "#eeeeee" },
      objects: [{ id: "cube", shape: "box" }, { id: "fern", model: "fern.glb", at: [1, 0, 1], scale: 0.2 }, { id: "cut", model: "cut.glb", at: [-1, 0, 1] }, { id: "gone", model: "gone.glb" }] };
    writeFileSync(join(workspace, "home", "scene.json"), JSON.stringify(scene));
    const store = new HomeSceneStore({ workspaceDir: workspace, lastGoodPath: join(root, "last-good.json"), pollMs: 60_000 });
    const view = store.refresh();
    expect(view.scene).toEqual(scene);
    expect(view.problems).toBeUndefined();
    expect(view.starter).toBe(false);
    expect(view.warnings).toHaveLength(2);
    expect(view.models).toEqual({ "fern.glb": { bytes: good.length, triangles: 12, pieces: 1, vertices: 3, pixels: 0, size: [2, 4, 1], min: [10, 0, 0], version: expect.stringMatching(/^[a-f0-9]{16}$/) } });
    // The file put right: a new revision, and both are drawn.
    const revision = view.revision;
    writeFileSync(join(assets, "cut.glb"), good);
    const next = store.refresh();
    expect(next.revision).not.toBe(revision);
    expect(Object.keys(next.models!)).toEqual(["fern.glb", "cut.glb"]);
    // A room without models says nothing of them.
    writeFileSync(join(workspace, "home", "scene.json"), JSON.stringify({ ...scene, objects: [{ id: "cube", shape: "box" }] }));
    expect(store.refresh().models).toBeUndefined();
  });

  it("home_check tells Tomo a model's name and numbers, the room's totals and each refusal, and nothing of what is in the file", async () => {
    const marker = "SECRET-TEXT-INSIDE-THE-MODEL";
    const good = makeGlb({ triangles: 12, doc: (doc) => { doc.asset.generator = marker; doc.nodes[0].name = marker; doc.extras = { note: marker }; }, extra: Buffer.from(marker) });
    writeFileSync(join(assets, "fern.glb"), good);
    writeFileSync(join(assets, "spare.glb"), makeGlb({ triangles: 1 }));
    writeFileSync(join(assets, "ext.glb"), makeGlb({ doc: (doc) => { doc.extensionsUsed = [marker, "KHR_draco_mesh_compression"]; doc.asset.copyright = marker; } }));
    const scene = { version: 1, room: { size: [6, 3, 6], floor: "#333333", walls: "#eeeeee" },
      objects: [{ id: "fern", model: "fern.glb", scale: 0.2 }, { id: "twin", model: "fern.glb", at: [2, 0, 0], scale: 0.2 }, { id: "ext", model: "ext.glb", at: [-2, 0, 0] }] };
    writeFileSync(join(workspace, "home", "scene.json"), JSON.stringify(scene));
    const service = new HomeService({ workspaceDir: workspace, lastGoodPath: join(root, "last.json"), bus: new WatchBus(), pollMs: 60_000 });
    service.start();
    try {
      const tool = buildHomeTools({ workspaceDir: workspace, allowed: () => true, service: () => service }).find((t) => t.name === "home_check")!;
      for (const brief of [false, true]) {
        const result = await tool.handler({ brief }, {});
        const out = result.content.flatMap((c) => c.type === "text" ? [c.text] : []).join("\n");
        expect(result.content.every((c) => c.type === "text")).toBe(true);
        expect(out).toContain("home_check: home/scene.json: no problems, 1 warning.");
        expect(out).toContain(`- fern.glb: ${Math.ceil(good.length / 1024)} KiB, 2×4×1 m (width × height × depth, before scale), 12 triangles in 1 piece, 3 points; placed 2 times`);
        expect(out).toContain("- spare.glb: 1 KiB, 2×4×1 m (width × height × depth, before scale), 1 triangle in 1 piece, 3 points; not placed");
        expect(out).toContain("- ext.glb: cannot be used: it uses 2 glTF extensions (KHR_draco_mesh_compression, and 1 the home has no name for)");
        expect(out).toContain(`Drawn in this scene: 24 triangles of 50000, 2 pieces of 300, 6 points of 150000, ${Math.ceil(good.length / 1024)} KiB of 6 MiB (one model: at most 20000 triangles, 100 pieces, 60000 points and 2 MiB).`);
        expect(out).toContain('objects[2] "ext": model "ext.glb" is in home/assets/ but cannot be used');
        expect(out).not.toContain(marker);
        expect(out.length).toBeLessThan(6000);
        if (brief) expect(out).toContain("The home shows this scene.");
      }
    } finally { service.stop(); }
    expect(JSON.stringify(checkOptionsFor(names()))).not.toContain(marker);
  });
});
