import { NAV_CELL, NAV_RADIUS } from "./nav.js";
import type { HomeSpot } from "./scene.js";

/** Shared by the page and home_check. Pure. */

/** Waiting visitors drawn at most (the caption still counts them all). */
export const MAX_WAITING_DRAWN = 8;
const WAITING_GAP = 0.7;
/** A walker's radius plus a cell, so the place is free floor and a seat can be walked to. */
const WAITING_WALL_GAP = NAV_RADIUS + NAV_CELL;
/** In a row through the overflow spot across its facing: 0, right, left, further right… */
export function waitingPosition(spot: HomeSpot, index: number, room: readonly [number, number, number]): [number, number, number] {
  const step = Math.ceil(index / 2) * (index % 2 ? 1 : -1) * WAITING_GAP;
  const facing = (spot.facing ?? 0) * Math.PI / 180;
  const clamp = (value: number, half: number) => Math.max(-half + WAITING_WALL_GAP, Math.min(half - WAITING_WALL_GAP, value));
  return [clamp(spot.at[0] + Math.cos(facing) * step, room[0] / 2), spot.at[1], clamp(spot.at[2] - Math.sin(facing) * step, room[2] / 2)];
}
