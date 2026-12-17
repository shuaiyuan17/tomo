import { useLayoutEffect, type RefObject } from "react";
import { MOTION_MS } from "./motion.js";
import { endOf, pastEnd } from "./rubber-band.js";

/**
 * How the chat moves. Every change (a bubble, a reply, the
 * composer growing or shrinking) is laid out at once, in one frame, with the
 * end of the conversation already in place; then the rows glide from where
 * the eye last had them to where they are. One thing moves the list, and only
 * by `transform`, so nothing is laid out again while it moves: no animated
 * height, no animated scroll position.
 *
 * The glide is a critically damped spring: no overshoot, and a change that
 * comes mid-way carries on from the place AND the speed the list has then. It
 * runs as Web Animations (a short list of keyframes computed here), off the
 * main thread, so a busy page does not make it stutter.
 *
 * The transform goes on the box INSIDE each visible row, not on the rows or
 * the list: the Message Scroller measures the rows to know where the reader
 * is, and must read where they are, not where they seem to be.
 */

/** The spring's stiffness (1/s): 97% of the way after `--motion-rise`, the time a new bubble takes to fade in. */
const OMEGA = 5.36 / (MOTION_MS.rise / 1000);
const STEP_S = 1 / 60;
/** Close enough to call it there (px). */
const REST_PX = 0.25;

export interface GlideState { /** How far from its place (px). */ x: number; /** How fast (px/s). */ v: number }

/** Where a glide that began at `from` is after `s` seconds. */
export function glideAt(from: GlideState, s: number): GlideState {
  const k = from.v + OMEGA * from.x, fade = Math.exp(-OMEGA * s);
  return { x: (from.x + k * s) * fade, v: (from.v - OMEGA * k * s) * fade };
}

/** A glide's positions, one per 60th of a second, from `from` to 0; a speed that would carry it past its place is held to what does not. */
export function glideSteps(from: GlideState): number[] {
  const out = [from.x];
  for (let s = STEP_S; s < 1; s += STEP_S) {
    const { x } = glideAt(from, s);
    if (Math.abs(x) < REST_PX) break;
    out.push(x);
  }
  out.push(0);
  return out;
}
export const glideMs = (steps: readonly number[]) => (steps.length - 1) * STEP_S * 1000;
/** The state a glide starts in, its speed held to what does not overshoot. */
export function glideFrom(x: number, v: number): GlideState {
  return { x, v: x > 0 ? Math.max(v, -OMEGA * x) : x < 0 ? Math.min(v, -OMEGA * x) : 0 };
}

export const stillMotion = () => typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches;

/** How long after a conversation opens its rows still take their size (its tool calls, its pictures): that shows in place. A new row glides even then. */
const OPENING_MS = 600;
/** As the Message Scroller, for which a reader within 8px of the last row's end is at the end; the stage's gap (24px) is under that. */
const AT_END_PX = 32;
/** The longest way a glide goes, in view heights: more than this (a very long reply, a reconnect's backlog) is a blur anyway. */
const MAX_VIEWS = 2;
/** At its place, not moving. */
const REST: GlideState = { x: 0, v: 0 };

interface Seen { main: number; width: number; height: number; pos: number; last: Element | undefined; /** The rows on screen at the end, from the last one up: where each is in the list. */ rows: Map<Element, number> }
/** One row's way to its place. */
interface Way { from: GlideState; steps: Keyframe[]; ms: number }
interface Glide { clock: Animation; on: Map<Element, Way & { animation: Animation }>; /** The ways of the rows (and of what sits above the first), from the last row up: null for one that stays. */ ways: Map<Element, Way | null> }

/**
 * A row's entry in `known` (rows in order, from the last one up), or for a row that was not on screen before, its
 * neighbour's: what goes in at the end comes up with the last one there was, what was above the view comes along with
 * the first; what goes in between two has no place to come from (null: it fades in where it is).
 */
export function wayOf<Row, T>(rows: readonly Row[], known: ReadonlyMap<Row, T>): Array<T | null> {
  const first = rows.findIndex((row) => known.has(row)), last = rows.reduce((at, row, i) => known.has(row) ? i : at, -1), ways = [...known.values()];
  if (!ways.length) return rows.map(() => null);
  return rows.map((row, i) => known.has(row) ? known.get(row)! : first < 0 || i < first ? ways[0]! : i > last ? ways.at(-1)! : null);
}

/**
 * Keeps the end in view while the reader is there, in the same frame as the
 * change (the scroller does it a frame later, which shows as a flicker), and
 * glides the rows there. `stage`: the box around the scroller's content; it
 * clips what is still below the end while the rows come up, or it could be
 * scrolled to. (Always, not only then: switching it would lay out every row.)
 */
export function useChatGlide(view: RefObject<HTMLElement | null>, stage: RefObject<HTMLElement | null>): void {
  useLayoutEffect(() => {
    const viewport = view.current, box = stage.current, list = box?.firstElementChild;
    if (!viewport || !box || !list || typeof ResizeObserver === "undefined") return;
    const main = viewport.closest("main");
    const opened = performance.now();
    let seen: Seen | null = null;
    /** How far past its end (`pastOf`) Safari's bounce had the list when last seen (rubber-band.ts). */
    let past = 0, pastOf = 0;
    const fade = viewport.parentElement?.querySelector("[data-slot=chat-fade]");
    let glide: Glide | null = null;

    /** Where a box is on its way now. */
    const now = (el: Element | null | undefined): GlideState => {
      const way = el && glide?.on.get(el);
      return way ? glideAt(way.from, Number(glide!.clock.currentTime ?? 0) / 1000) : REST;
    };
    const stop = () => {
      const old = glide;
      glide = null;
      if (old) for (const { animation } of old.on.values()) animation.cancel();
    };
    /** The rows on screen with the list `x` px lower, from the last one up, and what is above the first row once that is in view. Only the rows near the end are looked at, however long the conversation is. */
    const onScreen = (x: number): { rows: Element[]; above: Element[] } => {
      const top = viewport.getBoundingClientRect().top - x, rows: Element[] = [];
      for (let row = list.lastElementChild; row; row = row.previousElementSibling) {
        if (!(row as HTMLElement).dataset.messageId) continue;
        if (row.getBoundingClientRect().bottom < top) return { rows, above: [] };
        if (row.firstElementChild) rows.push(row);
      }
      return { rows, above: [...viewport.children].filter((el) => el !== box) };
    };
    const join = (el: Element | null | undefined, way: Way | null | undefined) => {
      // A file open for reading is a `position: fixed` overlay in its row: a transform would trap it.
      if (!glide || !el || !way || glide.on.has(el) || el.querySelector("[role=dialog]")) return;
      const animation = el.animate(way.steps, { duration: way.ms });
      if (glide.clock) {
        if (glide.clock.startTime !== null) animation.startTime = glide.clock.startTime;
        else animation.currentTime = glide.clock.currentTime;
      }
      glide.on.set(el, { ...way, animation });
    };
    /** Starts the animations of the rows on screen that have none yet. */
    const joinShown = () => {
      if (!glide) return;
      const { rows, above } = onScreen(Math.max(0, ...[...glide.on.keys()].map((el) => now(el).x)));
      const ways = wayOf(rows, glide.ways);
      rows.forEach((row, i) => join(row.firstElementChild, ways[i]));
      for (const el of above) join(el, ways.at(-1));
    };
    /** `froms`: where each row that was on screen starts. `withFade`: the composer took room. The fade over the list's end comes up with the list, or it would dim its last line at once. */
    const start = (froms: ReadonlyMap<Element, GlideState>, withFade: boolean) => {
      const faded = withFade || (!!fade && !!glide?.on.has(fade));
      stop();
      if (typeof box.animate !== "function") return;
      const made = new Map<string, Way>(), ways = new Map<Element, Way | null>();
      for (const [row, { x, v }] of froms) {
        if (Math.abs(x) < 1) { ways.set(row, null); continue; }
        const key = `${x.toFixed(1)} ${v.toFixed(0)}`, from = glideFrom(x, v);
        if (!made.has(key)) { const steps = glideSteps(from); made.set(key, { from, steps: steps.map((y) => ({ transform: `translateY(${y.toFixed(2)}px)` })), ms: glideMs(steps) }); }
        ways.set(row, made.get(key)!);
      }
      const longest = [...made.values()].sort((a, b) => b.ms - a.ms)[0];
      if (!longest) return;
      const mine: Glide = glide = { clock: undefined as unknown as Animation, on: new Map(), ways };
      joinShown();
      if (faded) join(fade, ways.values().next().value);
      const clock = [...mine.on.values()].sort((a, b) => b.ms - a.ms)[0];
      if (!clock) { glide = null; return; }
      mine.clock = clock.animation;
      mine.clock.addEventListener("finish", () => { if (glide === mine) stop(); });
    };
    /** A disclosure opening or closing by its height: it is already moving what is under it, frame by frame. */
    const unfolding = (within: Element | null | undefined, except?: Element) =>
      !!within && [...within.getElementsByClassName("motion-reveal")].some((el) => el.hasAttribute("data-moving") && !except?.contains(el));

    const update = () => {
      const end = endOf(viewport);
      const before = seen;
      const spacer = list.lastElementChild as HTMLElement | null;
      const following = !!before && !viewport.dataset.scrollable?.split(" ").includes("end") && !(spacer?.hasAttribute("data-message-scroller-spacer") && !spacer.hidden)
        && viewport.scrollTop >= Math.min(before.pos, end) - AT_END_PX;
      // (Past its end, it comes back there by itself.)
      if (following && pastEnd(viewport) <= 0.5) viewport.scrollTop = end;
      // Where the bounce had the list, as far as that is undone here: the rows carry on from there.
      const pulled = past - pastEnd(viewport);
      past = pastEnd(viewport);
      pastOf = end;
      // Where the view is when it is at the end (wherever the reader is now: a send takes them there first).
      const pos = Math.abs(viewport.scrollTop - end) <= 1 ? viewport.scrollTop : end, base = list.getBoundingClientRect().top;
      const shown = onScreen(viewport.scrollTop - pos).rows, at = (row: Element) => row.getBoundingClientRect().top - base;
      seen = { main: main?.clientHeight ?? 0, width: viewport.clientWidth, height: viewport.clientHeight, pos, last: shown[0], rows: new Map(shown.map((row) => [row, at(row)])) };
      // Filled: the conversation is taller than its view, so what is new comes up from the end; until then it rises in place (styles.css).
      box.toggleAttribute("data-filled", end > 0);
      if (!before || !following || stillMotion()) return;
      // The window, the on-screen keyboard or a panel beside the chat: everything is moving already.
      if (before.width !== seen.width || before.main !== seen.main) return;
      if (performance.now() - opened < OPENING_MS && seen.last === before.last) return;
      if (!pos && !before.pos) return;
      // How much further up each row now is, on screen: for the composer's height, and for what came in the list. All the
      // same, as a rule; but a message that goes in above the last ones (the owner's own, not recorded yet) moves only
      // what is above it. Each goes on from where it is on its way already.
      const byView = before.height - seen.height, view = byView && unfolding(main, list) ? 0 : byView, unfolds = unfolding(list);
      const far = viewport.clientHeight * MAX_VIEWS, froms = new Map<Element, GlideState>();
      let moved = false;
      for (const [row, was] of before.rows) {
        if (!row.isConnected) continue;
        const by = view + (unfolds ? 0 : (pos - (seen.rows.get(row) ?? at(row))) - (before.pos - was) - byView) - pulled, { x, v } = now(row.firstElementChild);
        if (Math.abs(by) >= 1) moved = true;
        froms.set(row, { x: Math.max(-far, Math.min(far, x + by)), v });
      }
      if (moved) start(froms, view >= 1);
    };

    const sizes = new ResizeObserver(update);
    sizes.observe(viewport);
    sizes.observe(list);
    // (joinShown:) a row that comes while the list moves (a streamed reply recorded: the same height, another element), or
    // that the reader scrolls to meanwhile, moves with it.
    const rows = new MutationObserver(joinShown);
    rows.observe(list, { childList: true });
    const onScroll = () => {
      const end = endOf(viewport), at = viewport.scrollTop;
      if (end === pastOf) past = pastEnd(viewport);
      // The list grew in its bounce, and `update` has not heard of it yet. If it is not at the new end (where the scroller
      // may have put it already), it goes there before the scroller looks: what springs back goes up, which the scroller
      // would take for the reader leaving the end.
      else if (past > 0.5 && at >= pastOf - 1 && at < end - 1) { past = at - pastOf; viewport.scrollTop = end; }
      joinShown();
    };
    // `capture`: before the scroller's own.
    viewport.addEventListener("scroll", onScroll, { passive: true, capture: true });
    // What came while the page was in the background is simply there on return.
    const onVisible = () => { seen = null; if (document.hidden) stop(); else update(); };
    document.addEventListener("visibilitychange", onVisible);
    return () => { sizes.disconnect(); rows.disconnect(); viewport.removeEventListener("scroll", onScroll, true); document.removeEventListener("visibilitychange", onVisible); stop(); };
  }, [view, stage]);
}
