/**
 * Tiny .glb files built in code, for the home's model tests: one triangle's
 * three points, drawn `triangles` times through its index list, under one
 * node. Nothing here comes from a real model.
 */

/** A glTF document as plain JSON a test may change before it is packed. */
export type GlbDoc = any;

export interface GlbOptions {
  triangles?: number;
  /** Changes the document before it is packed. */
  doc?: (doc: GlbDoc) => void;
  /** Bytes appended to the binary chunk (a file's weight; an embedded image). */
  extra?: Uint8Array;
}

/** The points: a triangle 1 wide, 2 high, 0.5 deep, its lowest corner at the origin. */
const POINTS = [0, 0, 0, 1, 0, 0, 0, 2, 0.5];

/** A model whose node moves it by (10, 0, 0) and doubles it: it reaches from (10, 0, 0) to (12, 4, 1). */
export function makeGlb(options: GlbOptions = {}): Buffer {
  const triangles = options.triangles ?? 2;
  const points = Buffer.alloc(36);
  POINTS.forEach((value, i) => points.writeFloatLE(value, i * 4));
  const order = Buffer.alloc(Math.ceil(triangles * 3 * 2 / 4) * 4);
  for (let i = 0; i < triangles * 3; i++) order.writeUInt16LE(i % 3, i * 2);
  const extra = Buffer.from(options.extra ?? []);
  const bin = Buffer.concat([points, order, extra, Buffer.alloc((4 - extra.length % 4) % 4)]);
  const doc: GlbDoc = {
    asset: { version: "2.0", generator: "tomo tests" },
    scene: 0,
    scenes: [{ nodes: [0] }],
    nodes: [{ mesh: 0, translation: [10, 0, 0], scale: [2, 2, 2] }],
    meshes: [{ primitives: [{ attributes: { POSITION: 0 }, indices: 1 }] }],
    accessors: [
      { bufferView: 0, componentType: 5126, count: 3, type: "VEC3", min: [0, 0, 0], max: [1, 2, 0.5] },
      { bufferView: 1, componentType: 5123, count: triangles * 3, type: "SCALAR" },
    ],
    bufferViews: [
      { buffer: 0, byteOffset: 0, byteLength: 36 },
      { buffer: 0, byteOffset: 36, byteLength: triangles * 3 * 2 },
      ...(extra.length ? [{ buffer: 0, byteOffset: 36 + order.length, byteLength: extra.length }] : []),
    ],
    buffers: [{ byteLength: bin.length }],
  };
  options.doc?.(doc);
  return packGlb(doc, bin);
}

/** Header, JSON chunk (padded with spaces), binary chunk. */
export function packGlb(doc: unknown, bin: Buffer = Buffer.alloc(0)): Buffer {
  let json = Buffer.from(JSON.stringify(doc), "utf8");
  json = Buffer.concat([json, Buffer.alloc((4 - json.length % 4) % 4, 0x20)]);
  const head = Buffer.alloc(20);
  head.writeUInt32LE(0x46546c67, 0); head.writeUInt32LE(2, 4);
  head.writeUInt32LE(20 + json.length + (bin.length ? 8 + bin.length : 0), 8);
  head.writeUInt32LE(json.length, 12); head.writeUInt32LE(0x4e4f534a, 16);
  if (!bin.length) return Buffer.concat([head, json]);
  const binHead = Buffer.alloc(8);
  binHead.writeUInt32LE(bin.length, 0); binHead.writeUInt32LE(0x004e4942, 4);
  return Buffer.concat([head, json, binHead, bin]);
}

/** A cube of `side` metres, twelve triangles, its base centre at its origin, in one flat colour that also glows (so it reads the same in any light). */
export function makeCubeGlb(side: number, rgb: [number, number, number], doc?: (doc: GlbDoc) => void): Buffer {
  const h = side / 2;
  const corners = [-h, 0, -h, h, 0, -h, h, side, -h, -h, side, -h, -h, 0, h, h, 0, h, h, side, h, -h, side, h];
  const faces = [0, 2, 1, 0, 3, 2, 4, 5, 6, 4, 6, 7, 0, 4, 7, 0, 7, 3, 1, 2, 6, 1, 6, 5, 3, 7, 6, 3, 6, 2, 0, 1, 5, 0, 5, 4];
  const points = Buffer.alloc(corners.length * 4);
  corners.forEach((value, i) => points.writeFloatLE(value, i * 4));
  const order = Buffer.alloc(faces.length * 2);
  faces.forEach((value, i) => order.writeUInt16LE(value, i * 2));
  const made: GlbDoc = {
    asset: { version: "2.0" }, scene: 0, scenes: [{ nodes: [0] }], nodes: [{ mesh: 0 }],
    meshes: [{ primitives: [{ attributes: { POSITION: 0 }, indices: 1, material: 0 }] }],
    materials: [{ pbrMetallicRoughness: { baseColorFactor: [...rgb, 1], metallicFactor: 0 }, emissiveFactor: rgb }],
    accessors: [
      { bufferView: 0, componentType: 5126, count: 8, type: "VEC3", min: [-h, 0, -h], max: [h, side, h] },
      { bufferView: 1, componentType: 5123, count: faces.length, type: "SCALAR" },
    ],
    bufferViews: [{ buffer: 0, byteOffset: 0, byteLength: points.length }, { buffer: 0, byteOffset: points.length, byteLength: order.length }],
    buffers: [{ byteLength: points.length + order.length }],
  };
  doc?.(made);
  return packGlb(made, Buffer.concat([points, order]));
}
