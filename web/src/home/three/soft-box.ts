import { BufferGeometry, Float32BufferAttribute } from "three";
import type { Vec3 } from "../evaluate.js";

/**
 * A rounded box standing on y = 0; at the largest radius it is a capsule or a sphere. Neighbouring faces
 * share points and normals, so there is no seam (three.js's RoundedBoxGeometry uses about five times the
 * vertices and leaves empty triangles).
 */
type Axis = 0 | 1 | 2;
/** Each face's axis, then the two across it. */
const FACE_AXES: [Axis, Axis, Axis][] = [[0, 1, 2], [1, 2, 0], [2, 0, 1]];
interface GridLine { lean: number; side: number }

export function softBox(size: Vec3, radius: number, steps: number): BufferGeometry {
  /** Half the flat part along an axis. */
  const halfFlat = (side: number) => { const half = side / 2 - radius; return half > 1e-6 ? half : 0; };
  const flat: Vec3 = [halfFlat(size[0]), halfFlat(size[1]), halfFlat(size[2])];
  const rise = Array.from({ length: steps + 1 }, (_, i) => i === steps ? 1 : Math.tan(i / steps * Math.PI / 4));
  /** The grid lines across an axis: the way the normal leans, and which side of the flat part it is on. */
  const linesOf = (half: number): GridLine[] => [
    ...[...rise].reverse().map((lean) => ({ lean: -lean, side: -1 })),
    ...rise.slice(half ? 0 : 1).map((lean) => ({ lean, side: 1 })),
  ];
  const lines: [GridLine[], GridLine[], GridLine[]] = [linesOf(flat[0]), linesOf(flat[1]), linesOf(flat[2])];
  const position: number[] = [], normal: number[] = [], index: number[] = [];
  for (const [axis, u, v] of FACE_AXES) for (const sign of [1, -1]) {
    const first = position.length / 3;
    for (const a of lines[u]) for (const b of lines[v]) {
      const length = Math.hypot(1, a.lean, b.lean);
      const n: Vec3 = [0, 0, 0], middle: Vec3 = [0, 0, 0];
      n[axis] = sign / length; n[u] = a.lean / length; n[v] = b.lean / length;
      middle[axis] = sign * flat[axis]; middle[u] = a.side * flat[u]; middle[v] = b.side * flat[v];
      normal.push(...n);
      position.push(middle[0] + n[0] * radius, middle[1] + n[1] * radius + size[1] / 2, middle[2] + n[2] * radius);
    }
    const across = lines[v].length;
    for (let i = 0; i < lines[u].length - 1; i++) for (let j = 0; j < across - 1; j++) {
      const p = first + i * across + j, q = p + across;
      // Counter-clockwise seen from outside.
      if (sign > 0) index.push(p, q, q + 1, p, q + 1, p + 1); else index.push(p, q + 1, q, p, p + 1, q + 1);
    }
  }
  const geometry = new BufferGeometry();
  geometry.setAttribute("position", new Float32BufferAttribute(position, 3));
  geometry.setAttribute("normal", new Float32BufferAttribute(normal, 3));
  geometry.setIndex(index);
  return geometry;
}
