import { afterEach, describe, expect, it } from "vitest";
import { Mesh, Vector3, type BufferGeometry, type MeshStandardMaterial } from "three";
import { softBox } from "../web/src/home/three/soft-box.js";
import { Resources, roundSteps } from "../web/src/home/three/resources.js";
import { buildNodes, retarget, stepPart } from "../web/src/home/three/build.js";
import { partEffects, type Vec3 } from "../web/src/home/evaluate.js";
import { layoutScene } from "../web/src/home/layout.js";
import { checkHomeScene } from "../src/home/check.js";
import { renderFloorPlan } from "../src/home/floor-plan.js";
import { edgeRadius, placeScene } from "../src/home/geometry.js";
import { buildNavGrid, NAV_WALKER } from "../src/home/nav.js";
import { homeSceneSchema, MAX_OBJECTS, type HomePart, type HomeShape } from "../src/home/scene.js";

// Smooth parts, the rounded box and the capsule: from the scene file to the triangles.

const resources = () => new Resources((name) => name, () => {});
const made: Resources[] = [];
const fresh = () => { const r = resources(); made.push(r); return r; };
afterEach(() => { for (const r of made.splice(0)) r.dispose(); });
const scene = (objects: HomePart[], more: object = {}) => homeSceneSchema.parse({ version: 1, room: { size: [8, 3, 8], floor: "#a9825b", walls: "#d9cdb6" }, objects, ...more });
const triangles = (g: BufferGeometry) => (g.index ?? g.getAttribute("position")).count / 3;

interface Triangle { points: Vector3[]; normals: Vector3[] }
/** A geometry's triangles as a mesh scaled by `scale` draws them (normals by the inverse scale, as the shader does). */
function trianglesOf(geometry: BufferGeometry, scale: Vec3 = [1, 1, 1]): Triangle[] {
  const position = geometry.getAttribute("position"), normal = geometry.getAttribute("normal");
  const at = (i: number) => geometry.index ? geometry.index.getX(i) : i;
  return Array.from({ length: triangles(geometry) }, (_, t) => {
    const corners = [0, 1, 2].map((k) => at(t * 3 + k));
    return { points: corners.map((i) => new Vector3().fromBufferAttribute(position, i).multiply(new Vector3(...scale))),
      normals: corners.map((i) => new Vector3().fromBufferAttribute(normal, i).divide(new Vector3(...scale)).normalize()) };
  });
}
/** Closed, facing outward, no slivers, and no seam: one point has one normal. */
function expectSound(list: Triangle[], oneNormalPerPoint: boolean): void {
  const key = (v: Vector3) => v.toArray().map((x) => Math.round(x * 1e4)).join();
  const edges = new Map<string, number>(), normals = new Map<string, Vector3>();
  for (const { points: [a, b, c], normals: n } of list) {
    const face = b.clone().sub(a).cross(c.clone().sub(a));
    expect(face.length()).toBeGreaterThan(1e-9);
    face.normalize();
    for (const each of n) expect(each.dot(face)).toBeGreaterThan(0.5);
    for (const [p, q] of [[a, b], [b, c], [c, a]]) edges.set(`${key(p)}|${key(q)}`, (edges.get(`${key(p)}|${key(q)}`) ?? 0) + 1);
    if (oneNormalPerPoint) [a, b, c].forEach((p, i) => {
      const known = normals.get(key(p));
      if (known) expect(known.distanceTo(n[i])).toBeLessThan(1e-3); else normals.set(key(p), n[i]);
    });
  }
  for (const [edge, count] of edges) { expect(count).toBe(1); expect(edges.get(edge.split("|").reverse().join("|"))).toBe(1); }
}
function expectFills(list: Triangle[], size: Vec3): void {
  for (let k = 0; k < 3; k++) {
    const values = list.flatMap((t) => t.points.map((p) => p.getComponent(k)));
    expect(Math.min(...values)).toBeCloseTo(k === 1 ? 0 : -size[k] / 2, 4);
    expect(Math.max(...values)).toBeCloseTo(k === 1 ? size[1] : size[k] / 2, 4);
  }
}
/** Every point lies `radius` from the box the flat parts span: the edges are circular, not stretched. */
function expectRound(list: Triangle[], size: Vec3, radius: number): void {
  for (const { points } of list) for (const p of points) {
    const out = [p.x, p.y - size[1] / 2, p.z].map((x, k) => Math.max(0, Math.abs(x) - (size[k] / 2 - radius)));
    expect(Math.hypot(...out)).toBeCloseTo(radius, 4);
  }
}

const SIZES: Vec3[] = [[1, 1, 1], [0.4, 1.2, 0.4], [2, 0.3, 1], [0.5, 0.2, 0.5], [0.3, 0.9, 0.5], [20, 0.01, 0.01], [0.05, 0.05, 3]];

describe("the rounded box and the capsule", () => {
  it.each(SIZES)("at %d × %d × %d are closed, seamless, fill their size from the floor up, and keep circular edges", (...size) => {
    for (const shape of ["rounded-box", "capsule"] as const) {
      const { geometry, scale } = fresh().shape(shape, size);
      const list = trianglesOf(geometry, scale);
      expect(new Set(scale).size).toBe(1);
      expectFills(list, size);
      expectRound(list, size, edgeRadius(shape, size));
      // A sliver of a part is too fine for the edge test's rounding; its shape is the same.
      if (Math.min(...size) >= 0.05) expectSound(list, true);
    }
  });
  it("take their radius from the shortest side: a quarter of it, or half for a capsule", () => {
    expect(edgeRadius("rounded-box", [2, 0.4, 1])).toBeCloseTo(0.1);
    expect(edgeRadius("capsule", [0.4, 1.2, 0.4])).toBeCloseTo(0.2);
    expect(edgeRadius("capsule", [0.5, 0.2, 0.5])).toBeCloseTo(0.1);
  });
  it("in one scene, each proportion and each level of detail gets its own geometry, and all go with the scene", () => {
    const r = resources();
    let gone = 0;
    const seen = new Set<BufferGeometry>();
    for (const shape of ["rounded-box", "capsule"] as const) {
      for (const size of [[0.2, 0.5, 0.2], [1, 0.2, 0.2], [0.2, 0.2, 1]] as Vec3[]) {
        const { geometry, scale } = r.shape(shape, size);
        expectFills(trianglesOf(geometry, scale), size);
        seen.add(geometry);
      }
      const near = r.shape(shape, [0.2, 0.5, 0.2], false, 10).geometry;
      expect(triangles(near)).toBeGreaterThan(triangles(r.shape(shape, [0.2, 0.5, 0.2]).geometry));
      seen.add(near);
    }
    expect(seen.size).toBe(8);
    for (const geometry of seen) geometry.addEventListener("dispose", () => { gone++; });
    r.dispose();
    expect(gone).toBe(8);
  });
  it("a tall capsule ends in half-spheres, and one as high as it is wide is a ball", () => {
    for (const { points } of trianglesOf(softBox([0.4, 1.2, 0.4], 0.2, 3))) for (const p of points)
      if (p.y > 1.0 + 1e-6) expect(p.distanceTo(new Vector3(0, 1, 0))).toBeCloseTo(0.2, 5);
    for (const { points } of trianglesOf(softBox([1, 1, 1], 0.5, 3))) for (const p of points) expect(p.distanceTo(new Vector3(0, 0.5, 0))).toBeCloseTo(0.5, 5);
  });
});

describe("smooth", () => {
  it("absent: the same geometry and flat shading as ever", () => {
    const r = fresh();
    const was: Array<[HomeShape, string, number]> = [["box", "BoxGeometry", 12], ["cylinder", "CylinderGeometry", 48], ["cone", "ConeGeometry", 20], ["sphere", "IcosahedronGeometry", 80]];
    for (const [shape, type, count] of was) for (const smooth of [undefined, false]) {
      const { geometry, scale } = r.shape(shape, [1, 2, 3], smooth, 4);
      expect([geometry.type, triangles(geometry), scale]).toEqual([type, count, [1, 2, 3]]);
    }
    expect(r.shape("box", [1, 2, 3], true).geometry.type).toBe("BoxGeometry");
    const { roots } = layoutScene(scene([{ shape: "sphere" }, { shape: "sphere", smooth: false }, { shape: "box", smooth: true }]));
    for (const m of meshes(buildNodes(roots, r).root)) expect((m.material as MeshStandardMaterial).flatShading).toBe(true);
  });
  it("a sphere has one normal a point and is closed, also when stretched", () => {
    for (const size of [[1, 1, 1], [0.5, 0.35, 0.9]] as Vec3[]) {
      const { geometry, scale } = fresh().shape("sphere", size, true);
      const list = trianglesOf(geometry, scale);
      expectSound(list, true); expectFills(list, size);
    }
  });
  it("a cylinder's and a cone's sides are smooth while their rims stay sharp", () => {
    for (const shape of ["cylinder", "cone"] as const) {
      const list = trianglesOf(fresh().shape(shape, [1, 1, 1], true).geometry);
      const caps = list.filter((t) => new Set(t.points.map((p) => p.y.toFixed(5))).size === 1);
      const sides = list.filter((t) => !caps.includes(t));
      expect(caps.length).toBeGreaterThan(0);
      for (const t of caps) for (const n of t.normals) expect(Math.abs(n.y)).toBeCloseTo(1, 5);
      for (const t of sides) {
        expect(t.normals[0].distanceTo(t.normals[1]) + t.normals[0].distanceTo(t.normals[2])).toBeGreaterThan(0.01);
        // The side leans out, never up into the cap.
        for (const n of t.normals) expect(n.y).toBeLessThan(0.5);
      }
    }
  });
  it("is cut more finely the larger it stands in the room, scales included, and never past 768 triangles", () => {
    expect([0.01, 0.03, 0.2, 2].map(roundSteps)).toEqual([1, 2, 3, 4]);
    const r = fresh();
    expect([0.05, 0.3, 2].map((d) => triangles(r.shape("sphere", [d, d, d], true).geometry))).toEqual([192, 432, 768]);
    expect(r.shape("sphere", [0.05, 0.05, 0.05], true, 10).geometry).toBe(r.shape("sphere", [0.3, 0.3, 0.3], true).geometry);
    // What rests on a scaled object is not scaled with it.
    const carried = layoutScene(scene([{ id: "base", shape: "box", size: [0.1, 0.1, 0.1], scale: 10 }, { on: "base", shape: "sphere", smooth: true, size: [0.05, 0.05, 0.05] }]));
    expect(meshes(buildNodes(carried.roots, r).root).map((m) => triangles(m.geometry))).toEqual([12, 192]);
    // The scale of everything above a part counts too.
    const { roots } = layoutScene(scene([{ scale: 4, parts: [{ scale: 3, parts: [{ shape: "sphere", smooth: true, size: [0.1, 0.1, 0.1] }] }] }]));
    expect(triangles(meshes(buildNodes(roots, r).root)[0].geometry)).toBe(768);
  });
  it("shares geometry and material between like parts", () => {
    const r = fresh();
    const parts: HomePart[] = [];
    for (let i = 0; i < 20; i++) parts.push({ shape: "sphere", smooth: true, size: [0.2 + i / 100, 0.2, 0.2], color: "#aa5500" }, { shape: "capsule", size: [0.2, 0.4, 0.2], color: "#aa5500" }, { shape: "capsule", size: [0.22, 0.44, 0.22], color: "#aa5500" });
    const all = meshes(buildNodes(layoutScene(scene(parts)).roots, r).root);
    expect(all).toHaveLength(60);
    expect(new Set(all.map((m) => m.geometry)).size).toBe(2);
    expect(new Set(all.map((m) => m.material)).size).toBe(1);
    expect((all[0].material as MeshStandardMaterial).flatShading).toBe(false);
    // A faceted part of the same colour keeps its own, faceted material.
    const [round, faceted] = meshes(buildNodes(layoutScene(scene([{ shape: "sphere", smooth: true, color: "#aa5500" }, { shape: "sphere", color: "#aa5500" }])).roots, r).root);
    expect(round.material).toBe(all[0].material);
    expect((faceted.material as MeshStandardMaterial).flatShading).toBe(true);
  });
});

function meshes(root: { traverse(fn: (o: unknown) => void): void }): Mesh[] {
  const out: Mesh[] = [];
  root.traverse((o) => { if (o instanceof Mesh) out.push(o); });
  return out;
}

describe("the new shapes in a room", () => {
  it("react like any part, with smooth materials of their own, also inside a kind that glows", () => {
    const r = fresh();
    const { roots } = layoutScene(scene([{ kind: "bear", scale: 2, reactions: [{ when: "working", do: "glow", color: "#ff0000" }, { when: "working", do: "tint", color: "#00ff00" }, { when: "working", do: "pulse" }] }],
      { kinds: { bear: { parts: [{ shape: "capsule", size: [0.2, 0.5, 0.2] }, { shape: "rounded-box" }, { shape: "cone", smooth: true }] } } }));
    const built = buildNodes(roots, r);
    const all = meshes(built.root);
    expect(built.parts[0].meshes).toHaveLength(3);
    for (const m of all) expect((m.material as MeshStandardMaterial).flatShading).toBe(false);
    retarget(built.parts[0], partEffects(roots[0].reactions, new Set(["working"]) as never));
    stepPart(built.parts[0], 5, 1.3, true);
    for (const m of all) { const at = m.material as MeshStandardMaterial; expect(at.color.getHexString()).toBe("00ff00"); expect(at.emissive.getHexString()).toBe("ff0000"); expect(at.emissiveIntensity).toBeGreaterThan(0.5); }
  });
  it("take up their size for what rests on them and for who walks past, as a box does", () => {
    const placed = (shape: HomeShape) => scene([{ id: "base", shape, size: [1, 0.6, 1.4], turn: [0, 30, 0] }, { shape: "box", size: [0.2, 0.2, 0.2], on: "base" }]);
    const box = placeScene(placed("box"));
    for (const shape of ["rounded-box", "capsule"] as const) {
      const s = placed(shape), placement = placeScene(s);
      expect(placement.objects.map((o) => o.box)).toEqual(box.objects.map((o) => o.box));
      expect(placement.objects[1].frame.t[1]).toBeCloseTo(0.6);
      expect([...buildNavGrid(s, { placement, walker: NAV_WALKER })!.region]).toEqual([...buildNavGrid(placed("box"), { placement: box, walker: NAV_WALKER })!.region]);
      const layout = layoutScene(s);
      expect(layout.roots[0].carried[0].at[1]).toBeCloseTo(0.6);
    }
  });
  it("are named in the floor plan, and smooth only where it does something", () => {
    const plan = renderFloorPlan(scene([{ shape: "capsule", size: [0.2, 0.5, 0.2] }, { shape: "rounded-box", smooth: true }, { shape: "sphere", smooth: true }, { shape: "cone" }]));
    expect(plan).toContain("objects[0]: capsule 0.2×0.5×0.2 m");
    expect(plan).toContain("objects[1]: rounded-box 1×1×1 m");
    expect(plan).toContain("objects[2]: smooth sphere 1×1×1 m");
    expect(plan).toContain("objects[3]: cone 1×1×1 m");
  });
});

describe("checking", () => {
  const check = (objects: HomePart[], more: object = {}) => checkHomeScene({ version: 1, room: { size: [8, 3, 8], floor: "#a9825b", walls: "#d9cdb6" }, objects, ...more });
  it("takes smooth where it works, or false anywhere, without a word", () => {
    const result = check([{ shape: "sphere", smooth: true }, { shape: "cylinder", smooth: true, at: [2, 0, 0] }, { shape: "cone", smooth: true, at: [-2, 0, 0] },
      { shape: "capsule", smooth: true, at: [0, 0, 2] }, { shape: "rounded-box", smooth: true, at: [2, 0, 2] }, { shape: "box", smooth: false, at: [-2, 0, 2] }]);
    expect(result).toMatchObject({ ok: true, problems: [], warnings: [] });
  });
  it("warns, and still draws, where smooth does nothing", () => {
    const result = check([{ shape: "box", smooth: true }, { kind: "pal", smooth: true, at: [2, 0, 0] }, { smooth: true, at: [-2, 0, 0], parts: [{ shape: "sphere" }] }, { sign: "hi", smooth: true, at: [0, 0, 2] }],
      { kinds: { pal: { parts: [{ shape: "sphere" }] } } });
    expect(result.ok).toBe(true);
    expect(result.warnings.map((w) => /^objects\[\d\]: smooth does nothing on a (\w+)/.exec(w)?.[1])).toEqual(["box", "kind", "group", "sign"]);
    expect(result.warnings[0]).toContain('"rounded-box"');
    expect(result.warnings[1]).toContain("not passed on");
  });
  it("refuses a smooth that is not true or false, and suggests the nearest shape", () => {
    expect(check([{ shape: "sphere", smooth: "yes" as never }]).problems[0]).toContain("objects[0].smooth");
    expect(check([{ shape: "roundedbox" as never }]).problems[0]).toContain('did you mean "rounded-box"?');
  });
  it("counts and bounds the new shapes like the others", () => {
    expect(check([{ shape: "capsule", size: [0.2, 21, 0.2] }]).problems[0]).toContain("the most is 20");
    expect(check([{ shape: "capsule", at: [9, 0, 0] }]).problems[0]).toContain("beyond the right wall");
    const pal = { parts: Array.from({ length: 48 }, () => ({ shape: "capsule" as const })) };
    expect(check(Array.from({ length: 9 }, () => ({ kind: "pal" })), { kinds: { pal } }).problems.join()).toContain(`the most is ${MAX_OBJECTS}`);
  });
});
