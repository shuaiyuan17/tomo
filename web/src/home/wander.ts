import type { HomeWander } from "../../../src/home/scene.js";
import { WANDER_EVERY_DEFAULT } from "./contract.js";
import { holds, type Conditions } from "./evaluate.js";

/**
 * Wandering, with the clock and dice passed in so a seed and a fake clock replay the same stroll.
 * Strolls while no rule holds and `wander.when` does (Tomo only while idle). Under reduced motion nobody
 * wanders: a jump every half minute says nothing (a rule's jump does, so it stays). A rule drops the wander
 * at once; when it stops, the character stays once where it is, then wanders.
 */

export type Random = () => number;

/** mulberry32. */
export function seeded(seed: number): Random {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** `leaveAt`: seconds on the caller's clock. */
export interface WanderState { spot: string; leaveAt: number }

/** It can, and nobody else is there or going there. */
export type Allowed = (from: string, to: string) => boolean;
export type Travel = (from: string, to: string) => number;

export interface Wanderer {
  spot: string;
  rules?: ReadonlyArray<{ when: string | string[]; spot: string }>;
  wander?: HomeWander;
}

export function stayFor(every: readonly [number, number] | undefined, random: Random): number {
  const [low, high] = every ?? WANDER_EVERY_DEFAULT;
  return low + (high - low) * random();
}

export function pickNext(spots: readonly string[], current: string | undefined, random: Random, allowed: (to: string) => boolean = () => true): string | undefined {
  const options = [...new Set(spots)].filter((spot) => spot !== current && allowed(spot));
  if (!options.length) return undefined;
  return options[Math.min(options.length - 1, Math.floor(random() * options.length))];
}

/** No rule holding is the caller's part. */
export function wanders(character: Wanderer, conditions: Conditions, options: { tomo: boolean; reduced: boolean }): boolean {
  const wander = character.wander;
  if (!wander || options.reduced) return false;
  if (options.tomo && !conditions.has("idle")) return false;
  return wander.when === undefined || holds(wander.when, conditions);
}

/** `first` (page just opened): put straight at a reachable wander spot, no walk; `allowed(at, at)`: `at` itself is free. */
export function startWander(wander: HomeWander, at: string, now: number, random: Random, options: { first?: boolean; allowed?: Allowed } = {}): WanderState {
  const allowed = options.allowed ?? (() => true);
  const spot = options.first ? pickNext(wander.spots, undefined, random, (to) => allowed(at, to)) ?? at : at;
  return { spot, leaveAt: now + stayFor(wander.every, random) };
}

export function stepWander(state: WanderState, wander: HomeWander, now: number, random: Random, options: { allowed?: Allowed; travel?: Travel } = {}): WanderState {
  if (now < state.leaveAt) return state;
  const allowed = options.allowed ?? (() => true);
  const next = pickNext(wander.spots, state.spot, random, (to) => allowed(state.spot, to));
  // Nowhere to go just now (the others are taken): stay another while.
  if (next === undefined) return { spot: state.spot, leaveAt: now + stayFor(wander.every, random) };
  return { spot: next, leaveAt: now + (options.travel?.(state.spot, next) ?? 0) + stayFor(wander.every, random) };
}

export interface Placing {
  spot: string;
  by: "rule" | "wander" | "spot";
  wander: WanderState | null;
}

/** The first rule that holds wins. `at` undefined: new on the page. `hold` (page hidden): a wander stays as it is, however late. */
export function placeCharacter(character: Wanderer, conditions: Conditions, previous: WanderState | null, now: number, random: Random,
  options: { tomo: boolean; reduced: boolean; at?: string; allowed?: Allowed; travel?: Travel; hold?: boolean }): Placing {
  const rule = character.rules?.find((r) => holds(r.when, conditions));
  if (rule) return { spot: rule.spot, by: "rule", wander: null };
  if (!character.wander || !wanders(character, conditions, options)) return { spot: character.spot, by: "spot", wander: null };
  const state = previous ?? startWander(character.wander, options.at ?? character.spot, now, random, { first: options.at === undefined, allowed: options.allowed });
  const next = options.hold && previous ? previous : stepWander(state, character.wander, now, random, { allowed: options.allowed, travel: options.travel });
  return { spot: next.spot, by: "wander", wander: next };
}
