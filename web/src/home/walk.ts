import type { Vec3 } from "../../../src/home/geometry.js";
import { findRoute, isFloor, NAV_HOP_ARC, NAV_MAX_HOP, NAV_PERCH_TOLERANCE, type FloorPoint, type Footprint, type NavGrid, type NavRoute } from "../../../src/home/nav.js";

/**
 * How a character gets from where it is to its spot, as a pure function of
 * time: no three.js, no clock. The stage plans a move once, when the target
 * changes, and asks `poseAt` every frame.
 *
 * A move is one of:
 * - a walk along a route nav.ts found: hop down from a perch (a seat, a
 *   cushion) to the floor if it starts on one, walk the straightened path at
 *   an even pace (easing in and out), hop up onto the target if it is a
 *   perch. A hop is a ballistic arc whose top is NAV_HOP_ARC above the perch,
 *   exactly the height nav.ts checked the hop's way against, so the
 *   animation never rises into something the check let it pass under
 *   (hopPhase). No step bounce under something hanging just above the
 *   walker's head room (lowOverhead);
 * - a blink, where there is no route (the target is sealed off, or the
 *   character is stuck): shrink away where it is, grow back at the target;
 * - a turn on the spot, when only the facing changed;
 * - nothing, when it is already there.
 * A move that starts mid-move eases from the fade and bounce it had then.
 */

/** Walking speed, m/s. */
export const WALK_SPEED = 1.5;
/** No move takes longer: a long way is walked faster. */
export const WALK_MAX_DURATION = 3.5;
/** A short walk takes at least this long (it would look like a twitch). */
export const WALK_MIN_DURATION = 0.45;
/** A hop takes this long, longer the further it goes (up to NAV_MAX_HOP). */
const HOP_MIN_DURATION = 0.35;
export const HOP_MAX_DURATION = 0.5;
/** Metres walked while turning to face a new stretch of the path. */
const TURN_DISTANCE = 0.2;
/** Seconds before arriving (on foot) spent turning to the spot's facing; also how long a turn on the spot takes. */
export const ARRIVE_TURN = 0.3;
/** Seconds to shrink away, and again to grow back, in a blink. */
export const BLINK_TIME = 0.3;
/** A little bounce per step while walking: one every STEP_LENGTH metres, STEP_HEIGHT high. */
const STEP_LENGTH = 0.32;
export const STEP_HEIGHT = 0.07;
/** Seconds over which a move started mid-move eases out the bounce it had. */
const CARRY_BOB = 0.15;
/** Seconds of easing in, and out, at the ends of a walk. */
const RAMP = 0.2;
/** Closer than this is the same place. */
const SAME = 0.01;

interface HopPhase {
  kind: "hop"; start: number; duration: number;
  /** Down from the start, or up onto the target. */
  role: "off" | "on";
  from: Vec3; to: Vec3;
  /** Height of the top of the arc. */
  peak: number;
  /** Fraction of the hop at which the top is reached. */
  apexAt: number;
  yaw0: number; yaw1: number;
}
/** One straight stretch of a walk. */
interface Stretch {
  from: Vec3; to: Vec3;
  /** Distance along the walk at its start and at its end. */
  start: number; end: number;
  /** Facing at its start (what it turns from), and the way it runs. */
  yaw: number; heading: number;
}
interface WalkPhase {
  kind: "walk"; start: number; duration: number;
  stretches: [Stretch, ...Stretch[]];
  /** Floor height at the start and at the end. */
  heights: [number, number];
  length: number;
  /** Fraction of the walk's time spent easing in (and again out). */
  ramp: number;
  bounce: boolean;
}
type Phase = HopPhase | WalkPhase;

export interface WalkPlan {
  kind: "still" | "turn" | "walk" | "blink";
  duration: number;
  from: Vec3; to: Vec3;
  fromYaw: number; toYaw: number;
  phases: Phase[];
  /** Whether it ends with a hop (then it turns to the spot's facing during the hop, not before). */
  hopsOn: boolean;
  /** How faded, and how far up a step, it was when this move started (a new target mid-move): eased back to 1 and 0. */
  carry?: Carry;
}
interface Carry { fade?: number; bob?: number }

export interface RouteOptions {
  speed?: number;
  /** The longest the move may take (a longer way is walked faster). Default WALK_MAX_DURATION; a wandering stroll has none. */
  maxDuration?: number;
  /** Bounce per step (off where something hangs just above its head room). Default true. */
  bounce?: boolean;
  /** The footprints of what the start, and the target, perch on: the hop stays above their top while over them. */
  perchOff?: readonly Footprint[];
  perchOn?: readonly Footprint[];
}
export interface MoveOptions { speed?: number; maxDuration?: number; fade?: number; bob?: number }

export interface WalkPose {
  /** Where it is, without the step bounce. */
  position: Vec3;
  /** The step bounce to add to position's height. */
  bob: number;
  yaw: number;
  /** 1 seen in full, 0 shrunk away (a blink). */
  fade: number;
}

const angleLerp = (a: number, b: number, t: number): number => { const d = ((b - a + Math.PI * 3) % (Math.PI * 2)) - Math.PI; return a + d * t; };
export const smooth = (t: number): number => { const u = Math.min(1, Math.max(0, t)); return u * u * (3 - 2 * u); };
const lerp3 = (a: Vec3, b: Vec3, t: number): Vec3 => [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t];
const flat = (a: Vec3, b: Vec3): number => Math.hypot(b[0] - a[0], b[2] - a[2]);
const heading = (a: Vec3, b: Vec3, otherwise: number): number => flat(a, b) > 0.05 ? Math.atan2(b[0] - a[0], b[2] - a[2]) : otherwise;
const dist3 = (a: Vec3, b: Vec3): number => Math.hypot(b[0] - a[0], b[1] - a[1], b[2] - a[2]);

/** The height of a hop at fraction `u`: a ballistic arc peaking at `peak`, reached at `apexAt`. */
function hopHeight(phase: HopPhase, u: number): number {
  const { from, to, peak, apexAt } = phase;
  if (u <= apexAt) { const k = apexAt > 0 ? (apexAt - u) / apexAt : 0; return peak - (peak - from[1]) * k * k; }
  const k = apexAt < 1 ? (u - apexAt) / (1 - apexAt) : 0;
  return peak - (peak - to[1]) * k * k;
}
/** The fraction of segment a–b (seen from above) where it first enters, and last leaves, any of `boxes`; undefined if it misses them all. */
function overBoxes(a: Vec3, b: Vec3, boxes: readonly Footprint[]): [number, number] | undefined {
  let first = Infinity, last = -Infinity;
  for (const box of boxes) {
    let t0 = 0, t1 = 1, hit = true;
    for (const [k, i] of [[0, 0], [2, 1]] as const) {
      const d = b[k] - a[k];
      if (Math.abs(d) < 1e-12) { if (a[k] <= box.min[i] || a[k] >= box.max[i]) hit = false; continue; }
      let ta = (box.min[i] - a[k]) / d, tb = (box.max[i] - a[k]) / d;
      if (ta > tb) [ta, tb] = [tb, ta];
      t0 = Math.max(t0, ta); t1 = Math.min(t1, tb);
    }
    if (hit && t0 < t1) { first = Math.min(first, t0); last = Math.max(last, t1); }
  }
  return first <= last ? [first, last] : undefined;
}
function hopPhase(role: "off" | "on", from: Vec3, to: Vec3, start: number, yaw0: number, yaw1: number, perch: readonly Footprint[] = []): HopPhase {
  // The top is NAV_HOP_ARC above the higher end (the perch), as nav.ts's clearHop assumes.
  const peak = Math.max(from[1], to[1], 0) + NAV_HOP_ARC;
  const rise = Math.sqrt(Math.max(0, peak - from[1])), fall = Math.sqrt(Math.max(0, peak - to[1]));
  let apexAt = rise + fall > 0 ? rise / (rise + fall) : 0.5;
  // Over what it perches on, the feet stay above the perch: the arc tops out before it gets there (hopping on), or
  // only after it has left it (hopping off), so that part of the arc is the side between the peak and the perch.
  const over = overBoxes(from, to, perch);
  // Not when the floor end is already under it (a pet under a seat): that would leap straight up.
  if (over && role === "on" && over[0] > 0.05) apexAt = Math.min(apexAt, over[0]);
  if (over && role === "off" && over[1] < 0.95) apexAt = Math.max(apexAt, over[1]);
  const duration = HOP_MIN_DURATION + (HOP_MAX_DURATION - HOP_MIN_DURATION) * Math.min(1, dist3(from, to) / NAV_MAX_HOP);
  return { kind: "hop", role, start, duration, from, to, peak, apexAt, yaw0, yaw1 };
}

/** Fraction of a walk's length covered at fraction `u` of its time: even pace, eased in and out over `ramp`. */
function walked(u: number, ramp: number): number {
  if (ramp <= 0) return u;
  const v = 1 / (1 - ramp);
  if (u < ramp) return (v * u * u) / (2 * ramp);
  if (u > 1 - ramp) return 1 - (v * (1 - u) * (1 - u)) / (2 * ramp);
  return v * (u - ramp / 2);
}

/** Nothing to do: already there, facing the right way. */
function planStill(at: Vec3, yaw: number): WalkPlan {
  return { kind: "still", duration: 0, from: at, to: at, fromYaw: yaw, toYaw: yaw, phases: [], hopsOn: false };
}
/** Turn on the spot. */
function planTurn(at: Vec3, fromYaw: number, toYaw: number): WalkPlan {
  return { kind: "turn", duration: ARRIVE_TURN, from: at, to: at, fromYaw, toYaw, phases: [], hopsOn: false };
}
/** Shrink away at `from`, grow back at `to`. */
export function planBlink(from: Vec3, to: Vec3, fromYaw: number, toYaw: number): WalkPlan {
  return { kind: "blink", duration: BLINK_TIME * 2, from, to, fromYaw, toYaw, phases: [], hopsOn: false };
}

/** Walk `route` (found by nav.ts from `from` to `to`): hop off, walk, hop on. */
export function planRoute(route: NavRoute, from: Vec3, to: Vec3, fromYaw: number, toYaw: number, options: RouteOptions = {}): WalkPlan {
  const speed = options.speed ?? WALK_SPEED;
  const hopOff = !isFloor(from), hopOn = !isFloor(to);
  const ground = route.points.map(([x, z]): Vec3 => [x, 0, z]);
  // No points: the walk is one point, under `from`.
  const first: Vec3 = ground[0] ?? [from[0], 0, from[2]];
  if (!ground.length) ground.push(first);
  const last = ground.at(-1) ?? first;
  // On the floor the walk runs from the floor place's own height to the other's (a rug, a pet bed); after a hop, from the floor.
  first[1] = hopOff ? 0 : from[1];
  last[1] = hopOn ? 0 : to[1];

  const phases: Phase[] = [];
  let t = 0, yaw = fromYaw;
  if (hopOff) {
    const toward = heading(from, first, fromYaw);
    const hop = hopPhase("off", from, first, t, yaw, toward, options.perchOff);
    phases.push(hop); t += hop.duration; yaw = toward;
  }
  const stretches: Stretch[] = [];
  let length = 0;
  for (const [i, b] of ground.entries()) {
    const a = ground[i - 1];
    if (!a) continue;
    const previous = stretches.at(-1);
    const end = length + flat(a, b);
    // Where the previous stretch's turn had got to by its end.
    const turned = previous ? angleLerp(previous.yaw, previous.heading, smooth((previous.end - previous.start) / TURN_DISTANCE)) : yaw;
    stretches.push({ from: a, to: b, start: length, end, yaw: turned, heading: heading(a, b, previous?.heading ?? yaw) });
    length = end;
  }
  let hopOnPhase: HopPhase | undefined;
  if (hopOn) hopOnPhase = hopPhase("on", last, to, 0, 0, toYaw, options.perchOn);
  const hopTime = (phases[0]?.duration ?? 0) + (hopOnPhase?.duration ?? 0);
  const [firstStretch, ...moreStretches] = stretches;
  if (firstStretch && length > 0) {
    let duration = length / speed;
    duration = Math.max(duration, WALK_MIN_DURATION - hopTime);
    duration = Math.min(duration, Math.max(0.1, (options.maxDuration ?? WALK_MAX_DURATION) - hopTime));
    const walk: WalkPhase = {
      kind: "walk", start: t, duration, stretches: [firstStretch, ...moreStretches], heights: [first[1], last[1]], length,
      ramp: Math.min(0.5, RAMP / duration), bounce: options.bounce ?? true,
    };
    phases.push(walk); t += duration;
    yaw = walkYaw(walk, length);
  }
  if (hopOnPhase) {
    hopOnPhase.start = t; hopOnPhase.yaw0 = yaw;
    phases.push(hopOnPhase); t += hopOnPhase.duration;
  }
  if (!phases.length) return dist3(from, to) < SAME ? planStill(to, toYaw) : planBlink(from, to, fromYaw, toYaw);
  return { kind: "walk", duration: t, from, to, fromYaw, toYaw, phases, hopsOn: hopOn };
}

/** The stretch `d` along the walk is on: the first that ends at or past it, else the last. */
function stretchAt(walk: WalkPhase, d: number): Stretch {
  let found = walk.stretches[0];
  for (const next of walk.stretches) {
    if (d <= found.end) break;
    found = next;
  }
  return found;
}
function walkYaw(walk: WalkPhase, d: number): number {
  const stretch = stretchAt(walk, d);
  return angleLerp(stretch.yaw, stretch.heading, smooth((d - stretch.start) / TURN_DISTANCE));
}

/**
 * The move from `from` to `to` on `grid` (null: no grid, so no route): the
 * same place is no move (or a turn), no route is a blink, else the walk.
 */
export function planMove(grid: NavGrid | null, from: Vec3, to: Vec3, fromYaw: number, toYaw: number, options: MoveOptions = {}): WalkPlan {
  return withCarry(move(grid, from, to, fromYaw, toYaw, options.speed, options.maxDuration), { fade: options.fade, bob: options.bob });
}
function move(grid: NavGrid | null, from: Vec3, to: Vec3, fromYaw: number, toYaw: number, speed?: number, maxDuration?: number): WalkPlan {
  if (dist3(from, to) < SAME) return Math.abs(angleLerp(fromYaw, toYaw, 1) - fromYaw) > 0.001 ? planTurn(to, fromYaw, toYaw) : planStill(to, toYaw);
  const found = grid ? findRoute(grid, from, to) : null;
  if (!grid || !found?.ok) return planBlink(from, to, fromYaw, toYaw);
  const { points } = found.route;
  return planRoute(found.route, from, to, fromYaw, toYaw, {
    speed, maxDuration, bounce: !lowOverhead(grid, points, Math.max(isFloor(from) ? from[1] : 0, isFloor(to) ? to[1] : 0, 0)),
    perchOff: isFloor(from) ? [] : perchedOn(grid, from), perchOn: isFloor(to) ? [] : perchedOn(grid, to),
  });
}
/**
 * What `at` perches on, by nav.ts's rule (clearHop): its footprint holds
 * `at`, its top is within NAV_PERCH_TOLERANCE of it. Grown by the walker's
 * radius: the body is over it before the feet are.
 */
function perchedOn(grid: NavGrid, at: Vec3): Footprint[] {
  const r = grid.radius;
  return grid.hurdles.filter((h) => Math.abs(h.top - at[1]) <= NAV_PERCH_TOLERANCE
    && at[0] >= h.min[0] && at[0] <= h.max[0] && at[2] >= h.min[1] && at[2] <= h.max[1])
    .map((h): Footprint => ({ min: [h.min[0] - r, h.min[1] - r], max: [h.max[0] + r, h.max[1] + r] }));
}
/**
 * Whether anything the walk passes under (within its radius) starts less
 * than a step bounce above its head room, from the highest its feet get
 * (`feet`: a raised floor spot, a pet bed, at either end): the grid let it
 * walk under that, but not bounce into it.
 */
function lowOverhead(grid: NavGrid, points: readonly FloorPoint[], feet: number): boolean {
  const low = grid.hurdles.filter((h) => h.bottom >= grid.headroom && h.bottom < grid.headroom + feet + STEP_HEIGHT);
  if (!low.length) return false;
  for (const [i, b] of points.entries()) {
    const a = points[i - 1];
    if (!a) continue;
    const n = Math.max(1, Math.ceil(Math.hypot(b[0] - a[0], b[1] - a[1]) / 0.02));
    for (let s = 0; s <= n; s++) {
      const x = a[0] + ((b[0] - a[0]) * s) / n, z = a[1] + ((b[1] - a[1]) * s) / n;
      for (const h of low) {
        const dx = Math.max(h.min[0] - x, 0, x - h.max[0]), dz = Math.max(h.min[1] - z, 0, z - h.max[1]);
        if (dx * dx + dz * dz < grid.radius * grid.radius) return true;
      }
    }
  }
  return false;
}
/** A move started mid-move: it eases from the fade and bounce it had (a still move then lasts long enough to). */
function withCarry(plan: WalkPlan, carry: Carry): WalkPlan {
  const fade = carry.fade ?? 1, bob = carry.bob ?? 0;
  if (fade >= 1 && bob <= 0) return plan;
  const duration = Math.max(plan.duration, fade < 1 ? BLINK_TIME : 0, bob > 0 ? CARRY_BOB : 0);
  return { ...plan, duration, carry: { fade, bob } };
}

/**
 * Whether the character is walking or hopping `t` seconds into the move:
 * only during a walk's own phases. A turn on the spot, a blink, standing
 * still, and the easing a carried-over fade or bounce adds past the last
 * phase, are not walking.
 */
export function movingAt(plan: WalkPlan | null, t: number): boolean {
  if (!plan || plan.kind !== "walk" || t < 0) return false;
  return plan.phases.some((p) => t >= p.start && t < p.start + p.duration);
}

/** Where the move has got to `t` seconds after it started. */
export function poseAt(plan: WalkPlan, t: number): WalkPose {
  const pose = basePose(plan, t);
  const carry = plan.carry;
  if (!carry || t >= plan.duration) return pose;
  const fade = carry.fade ?? 1, bob = carry.bob ?? 0;
  // A blink shrinks away from where it was; anything else grows back from it.
  if (fade < 1) pose.fade = plan.kind === "blink" && t < BLINK_TIME ? pose.fade * fade : plan.kind === "blink" ? pose.fade : fade + (pose.fade - fade) * smooth(t / BLINK_TIME);
  if (bob > 0) pose.bob += bob * (1 - smooth(t / CARRY_BOB));
  return pose;
}
function basePose(plan: WalkPlan, t: number): WalkPose {
  if (t >= plan.duration) return { position: [...plan.to], bob: 0, yaw: plan.toYaw, fade: 1 };
  if (t <= 0) return { position: [...plan.from], bob: 0, yaw: plan.fromYaw, fade: 1 };
  if (plan.kind === "blink") {
    return t < BLINK_TIME
      ? { position: [...plan.from], bob: 0, yaw: plan.fromYaw, fade: 1 - smooth(t / BLINK_TIME) }
      : { position: [...plan.to], bob: 0, yaw: plan.toYaw, fade: smooth((t - BLINK_TIME) / BLINK_TIME) };
  }
  if (plan.kind !== "walk") return { position: [...plan.to], bob: 0, yaw: angleLerp(plan.fromYaw, plan.toYaw, smooth(t / plan.duration)), fade: 1 };

  const phase = plan.phases.find((p) => t < p.start + p.duration) ?? plan.phases.at(-1);
  if (!phase) return { position: [...plan.to], bob: 0, yaw: plan.toYaw, fade: 1 };
  const u = Math.min(1, Math.max(0, (t - phase.start) / phase.duration));
  let position: Vec3, yaw: number, bob = 0;
  if (phase.kind === "hop") {
    position = lerp3(phase.from, phase.to, u);
    position[1] = hopHeight(phase, u);
    // Hopping off it turns toward the floor in the first half; hopping on, to the spot's facing over the whole hop.
    yaw = angleLerp(phase.yaw0, phase.yaw1, smooth(phase.role === "off" ? u * 2 : u));
  } else {
    const d = walked(u, phase.ramp) * phase.length;
    const on = stretchAt(phase, d);
    const stretch = on.end - on.start;
    position = lerp3(on.from, on.to, stretch > 0 ? (d - on.start) / stretch : 1);
    // Height runs evenly from one end's floor height to the other's.
    const f = phase.length > 0 ? d / phase.length : 1;
    position[1] = phase.heights[0] + (phase.heights[1] - phase.heights[0]) * f;
    yaw = walkYaw(phase, d);
    if (phase.bounce && phase.length > 0.05) bob = Math.abs(Math.sin(Math.PI * Math.max(1, Math.round(phase.length / STEP_LENGTH)) * f)) * STEP_HEIGHT;
  }
  // Not ending with a hop: turn to the spot's facing over the last moments.
  if (!plan.hopsOn) {
    const left = plan.duration - t;
    if (left < ARRIVE_TURN) yaw = angleLerp(yaw, plan.toYaw, smooth(1 - left / ARRIVE_TURN));
  }
  return { position, bob, yaw, fade: 1 };
}
