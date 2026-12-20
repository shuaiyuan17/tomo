import type { HomePart, HomeReaction, HomeScene, HomeShape } from "./scene.js";

/**
 * Where every part of a scene ends up, as the whole-scene check and the floor
 * plan both need it. Pure, bounded, and never trusts the scene to be sane:
 * kind cycles are cut, and the walk stops at a node budget.
 *
 * The placement rules are scene.ts's, in detail:
 * - a part's `at` is its base centre in its parent's frame, then `turn`
 *   rotates it (degrees, three.js order X then Y then Z), then `scale`
 *   multiplies it and everything in it uniformly (sizes and positions);
 * - a shape, picture, sign or window occupies `size` (default [1, 1, 1])
 *   standing on its base: y from 0 to size[1], x and z centred;
 * - a `kind` reference places that kind's parts as its children; a group
 *   (no shape, kind, picture, sign or window) is only a frame: its `size`
 *   means nothing (`scale` does);
 * - a top-level object with `on` is placed in the turned frame of the object
 *   it sits on, moved up to that object's top (the top of its own size for a
 *   shape, the top of its parts for a group or kind). It does not inherit
 *   that object's `scale`: it rests on it, it is not part of it.
 */

export type Vec3 = [number, number, number];
/** Row-major 3×3 rotation, a translation and a uniform scale (applied before the rotation). */
type Mat3 = [number, number, number, number, number, number, number, number, number];
interface Frame { r: Mat3; t: Vec3; s: number }
export interface Box { min: Vec3; max: Vec3 }

const IDENTITY: Frame = { r: [1, 0, 0, 0, 1, 0, 0, 0, 1], t: [0, 0, 0], s: 1 };

/** Safety stop for the walk; well above MAX_OBJECTS so the count check still sees an overflow. */
const WALK_BUDGET = 4000;

function rotation(turn: Readonly<Vec3> | undefined): Mat3 {
  if (!turn || (turn[0] === 0 && turn[1] === 0 && turn[2] === 0)) return IDENTITY.r;
  const radians = (degrees: number): number => (degrees * Math.PI) / 180;
  const [x, y, z] = [radians(turn[0]), radians(turn[1]), radians(turn[2])];
  const [a, b] = [Math.cos(x), Math.sin(x)];
  const [c, d] = [Math.cos(y), Math.sin(y)];
  const [e, f] = [Math.cos(z), Math.sin(z)];
  // three.js Euler 'XYZ': R = Rx · Ry · Rz.
  return [
    c * e, -c * f, d,
    a * f + b * e * d, a * e - b * f * d, -b * c,
    b * f - a * e * d, b * e + a * f * d, a * c,
  ];
}
// Literal indices, not array destructuring, in these two: placement runs them for every part, and destructuring is much slower.
function mul(m: Mat3, n: Mat3): Mat3 {
  return [
    m[0] * n[0] + m[1] * n[3] + m[2] * n[6], m[0] * n[1] + m[1] * n[4] + m[2] * n[7], m[0] * n[2] + m[1] * n[5] + m[2] * n[8],
    m[3] * n[0] + m[4] * n[3] + m[5] * n[6], m[3] * n[1] + m[4] * n[4] + m[5] * n[7], m[3] * n[2] + m[4] * n[5] + m[5] * n[8],
    m[6] * n[0] + m[7] * n[3] + m[8] * n[6], m[6] * n[1] + m[7] * n[4] + m[8] * n[7], m[6] * n[2] + m[7] * n[5] + m[8] * n[8],
  ];
}
function apply(frame: Frame, point: Readonly<Vec3>): Vec3 {
  const { r, s, t } = frame;
  const x = point[0] * s, y = point[1] * s, z = point[2] * s;
  return [r[0] * x + r[1] * y + r[2] * z + t[0], r[3] * x + r[4] * y + r[5] * z + t[1], r[6] * x + r[7] * y + r[8] * z + t[2]];
}
/** `parent` then a child at `at`, turned by `turn`, scaled by `scale`. */
function child(parent: Frame, at: Readonly<Vec3> | undefined, turn: Readonly<Vec3> | undefined, scale = 1): Frame {
  return { t: apply(parent, at ?? [0, 0, 0]), r: mul(parent.r, rotation(turn)), s: parent.s * scale };
}
/** `f` on each axis of `a` and `b`. */
export function perAxis(a: Readonly<Vec3>, b: Readonly<Vec3>, f: (x: number, y: number) => number): Vec3 {
  return [f(a[0], b[0]), f(a[1], b[1]), f(a[2], b[2])];
}
/** The world box of a local box (corners transformed, then bounded). */
function boxIn(frame: Frame, local: Box): Box {
  const min: Vec3 = [Infinity, Infinity, Infinity];
  const max: Vec3 = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < 8; i++) {
    const p = apply(frame, [i & 1 ? local.max[0] : local.min[0], i & 2 ? local.max[1] : local.min[1], i & 4 ? local.max[2] : local.min[2]]);
    min[0] = Math.min(min[0], p[0]); max[0] = Math.max(max[0], p[0]);
    min[1] = Math.min(min[1], p[1]); max[1] = Math.max(max[1], p[1]);
    min[2] = Math.min(min[2], p[2]); max[2] = Math.max(max[2], p[2]);
  }
  return { min, max };
}
function union(a: Box | undefined, b: Box): Box {
  if (!a) return { min: [...b.min], max: [...b.max] };
  return { min: perAxis(a.min, b.min, Math.min), max: perAxis(a.max, b.max, Math.max) };
}
export function centre(box: Box): Vec3 { return perAxis(box.min, box.max, (lo, hi) => (lo + hi) / 2); }

/** What a part is: exactly one of these, or a group. */
export type PartWhat = "shape" | "kind" | "picture" | "sign" | "window" | "group";
export function whatOf(part: HomePart): PartWhat[] {
  const out: PartWhat[] = [];
  if (part.shape !== undefined) out.push("shape");
  if (part.kind !== undefined) out.push("kind");
  if (part.picture !== undefined) out.push("picture");
  if (part.sign !== undefined) out.push("sign");
  if (part.window !== undefined) out.push("window");
  return out;
}

/** A drawn part (shape, picture, sign or window) in world space. */
interface PlacedLeaf {
  /** Index of the top-level object it belongs to. */
  object: number;
  part: HomePart;
  box: Box;
  /** A shape (pictures, signs and windows are flat panels, not solid). */
  solid: boolean;
  /** The show and hide reactions on it and on what it is part of: when present, it is drawn only some of the time. */
  toggles?: HomeReaction[];
}
interface PlacedObject {
  index: number;
  part: HomePart;
  /** Its own frame (base centre, turned). */
  frame: Frame;
  /** Everything it draws, in world space; undefined when it draws nothing. */
  box?: Box;
  leaves: PlacedLeaf[];
  /** Index of the object it sits on, when `on` names one that could be placed. */
  on?: number;
}
export interface Placement { objects: PlacedObject[]; truncated: boolean }

/** A rounded box's edge radius, as a share of its shortest side. */
export const ROUNDED_BOX_EDGE = 0.25;
/**
 * The radius of a rounded box's or capsule's round edges, in the units of
 * `size`. It comes from the shortest side alone, so the edges stay circular
 * whatever the proportions. A capsule is as round as its size allows: it runs
 * along its longest side, and its ends are true half-spheres when the other
 * two sides are equal. With no side longer than the others (too low to stand
 * up, say) it is a cushion with fully round edges, never a squashed capsule.
 */
export function edgeRadius(shape: HomeShape, size: Readonly<Vec3>): number {
  const shortest = Math.min(size[0], size[1], size[2]);
  return shape === "capsule" ? shortest / 2 : shape === "rounded-box" ? shortest * ROUNDED_BOX_EDGE : 0;
}

/** The local box of a leaf part (before its frame). */
function leafBox(part: HomePart): Box {
  const [w, h, d] = part.size ?? [1, 1, 1];
  return { min: [-w / 2, 0, -d / 2], max: [w / 2, h, d / 2] };
}

/**
 * Places every top-level object of a schema-valid scene. A kind reference
 * that is missing or that would recurse into itself places nothing more; an
 * `on` that names nothing (or a cycle) places the object on the floor.
 */
export function placeScene(scene: HomeScene): Placement {
  let budget = WALK_BUDGET;
  let truncated = false;
  // Own entries only: a kind named like an Object.prototype key ("constructor") is not defined by that.
  const kinds = new Map(Object.entries(scene.kinds ?? {}));
  const ids = new Map<string, number>();
  scene.objects.forEach((object, index) => { if (object.id && !ids.has(object.id)) ids.set(object.id, index); });

  const walk = (part: HomePart, frame: Frame, object: number, leaves: PlacedLeaf[], stack: string[], above: HomeReaction[]): void => {
    if (--budget < 0) { truncated = true; return; }
    const what = whatOf(part);
    const own = (part.reactions ?? []).filter((r) => r.do === "show" || r.do === "hide");
    const toggles = own.length ? [...above, ...own] : above;
    if (what.includes("shape") || what.includes("picture") || what.includes("sign") || what.includes("window")) {
      leaves.push({ object, part, box: boxIn(frame, leafBox(part)), solid: what.includes("shape"), ...(toggles.length ? { toggles } : {}) });
    }
    const kind = part.kind !== undefined ? kinds.get(part.kind) : undefined;
    if (part.kind !== undefined && kind && !stack.includes(part.kind)) {
      for (const sub of kind.parts) walk(sub, child(frame, sub.at, sub.turn, sub.scale), object, leaves, [...stack, part.kind], toggles);
    }
    for (const sub of part.parts ?? []) walk(sub, child(frame, sub.at, sub.turn, sub.scale), object, leaves, stack, toggles);
  };

  const placed = new Map<number, PlacedObject>();
  const placing = new Set<number>();
  const place = (index: number, part: HomePart): PlacedObject => {
    const done = placed.get(index);
    if (done) return done;
    let base: Frame = IDENTITY;
    let on: number | undefined;
    const target = part.on !== undefined ? ids.get(part.on) : undefined;
    const targetPart = target !== undefined ? scene.objects[target] : undefined;
    placing.add(index);
    if (target !== undefined && targetPart && target !== index && !placing.has(target)) {
      const below = place(target, targetPart);
      on = target;
      // Its top, in its turned frame, but not its scale: what rests on it is not part of it.
      base = { ...child(below.frame, [0, topOf(below), 0], undefined), s: 1 };
    }
    placing.delete(index);
    const frame = child(base, part.at, part.turn, part.scale);
    const leaves: PlacedLeaf[] = [];
    walk(part, frame, index, leaves, [], []);
    let box: Box | undefined;
    for (const leaf of leaves) box = union(box, leaf.box);
    const result: PlacedObject = { index, part, frame, leaves, ...(box ? { box } : {}), ...(on !== undefined ? { on } : {}) };
    placed.set(index, result);
    return result;
  };
  const objects = scene.objects.map((part, index) => place(index, part));
  return { objects, truncated };
}

/**
 * The height of an object's top above its own base, in its own frame: its
 * size for a shape, picture, sign or window, else the top of what it draws.
 */
function topOf(object: PlacedObject): number {
  const what = whatOf(object.part);
  if (what.includes("shape") || what.includes("picture") || what.includes("sign") || what.includes("window")) return (object.part.size ?? [1, 1, 1])[1];
  if (!object.box) return 0;
  // Its drawn box is in world units; the frame scales again, so undo its scale.
  return Math.max(0, object.box.max[1] - object.frame.t[1]) / object.frame.s;
}

/** The room as a box: x and z centred on the origin, y from the floor up. */
export function roomBox(scene: HomeScene): Box {
  const [w, h, d] = scene.room.size;
  return { min: [-w / 2, 0, -d / 2], max: [w / 2, h, d / 2] };
}

/** A number as the checker and floor plan write it: at most two decimals, no trailing zeros. */
export function num(value: number): string {
  const rounded = Math.round(value * 100) / 100;
  return Object.is(rounded, -0) ? "0" : String(rounded);
}
export function vec(value: readonly number[]): string { return `(${value.map(num).join(", ")})`; }
