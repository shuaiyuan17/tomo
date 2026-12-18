import { useCallback, useEffect, useLayoutEffect, useRef } from "react";
import { EASE_SOFT, MOTION_MS } from "../motion.js";

/**
 * Home's room and the conversation trading places (the conversation in the
 * middle, the room a side column, and back). The layout changes in one
 * commit, as every layout here does; then each column glides from where it
 * was on screen to where it now is, by `transform` alone: a FLIP with
 * Motion's imperative `animate()`, not `layout` on the columns (that would
 * measure the conversation on every render). Its size is final at once, so
 * nothing inside is stretched, and the room re-fits its canvas once.
 *
 * Interrupted mid-way, the next swap starts from where each column is shown
 * (the measured box includes the transform). With reduced motion, or before
 * the animation module has loaded, the columns are simply in their new place.
 */

type Animate = typeof import("../motion-animate.js").animate;
let animateFn: Animate | undefined;
const loadAnimate = () => import("../motion-animate.js").then((m) => { animateFn = m.animate; }, () => { /* No glide: the swap still happens. */ });
const reducedMotion = () => typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches;
/**
 * The room's width as a side column: `w-[clamp(280px,28vw,420px)]` in home-page.tsx, the same numbers.
 * The Tasks rail leaves this much room for it, so the conversation in the middle is never crushed.
 */
export function sideRoomWidth(viewport: number): number { return Math.round(Math.min(420, Math.max(280, viewport * 0.28))); }
/** The columns that trade places, by id. */
export const SWAP_COLUMNS = ["home", "conversation"] as const;

/**
 * `prepare()` before the state that swaps the columns changes; the glide
 * plays once `swapped` has. `enabled`: the swap can be pressed (fetches the
 * animation module ahead of the press).
 */
export function useSwapGlide(swapped: boolean, enabled: boolean): () => void {
  const before = useRef<Map<string, number> | null>(null);
  const running = useRef<Array<{ stop(): void }>>([]);
  useEffect(() => { if (enabled && !animateFn) void loadAnimate(); }, [enabled]);
  useEffect(() => () => { for (const glide of running.current) glide.stop(); }, []);
  const prepare = useCallback(() => {
    const lefts = new Map<string, number>();
    for (const id of SWAP_COLUMNS) {
      const element = document.getElementById(id);
      if (element) lefts.set(id, element.getBoundingClientRect().left);
    }
    before.current = lefts;
  }, []);
  useLayoutEffect(() => {
    const lefts = before.current;
    before.current = null;
    // Any change of `swapped` (a press, the conversation closing, a narrower window) ends a glide still running:
    // its offset was measured for the layout before.
    for (const glide of running.current) glide.stop();
    running.current = [];
    for (const id of SWAP_COLUMNS) { const element = document.getElementById(id); if (element) element.style.transform = ""; }
    if (!lefts) return;
    const animate = animateFn;
    for (const id of SWAP_COLUMNS) {
      const element = document.getElementById(id);
      if (!element) continue;
      element.style.transform = "";
      const from = lefts.get(id);
      if (!animate || reducedMotion() || from === undefined) continue;
      const dx = Math.round(from - element.getBoundingClientRect().left);
      if (!dx) continue;
      const glide = animate(element, { transform: [`translateX(${dx}px)`, "translateX(0px)"] }, { duration: MOTION_MS.grow / 1000, ease: EASE_SOFT });
      // Nothing left behind: a transform would make the column the containing block of anything fixed inside it.
      // Motion writes the last keyframe inline as it finishes (after its promise settles), so it is cleared a frame on.
      void glide.then(() => requestAnimationFrame(() => { if (element.style.transform === "translateX(0px)") element.style.transform = ""; }), () => {});
      running.current.push(glide);
    }
  }, [swapped]);
  return prepare;
}
