import { useLayoutEffect, type RefObject } from "react";
import { glideAt, glideFrom, glideMs, glideSteps, stillOpening, type GlideState } from "./chat-glide.js";
import { reducedMotion } from "./motion.js";

/**
 * A reply's words go in above what its turn left behind, which gives way: the page is laid out at once, and these
 * rows travel down to their place from where they were, on the chat's own spring (chat-glide.ts). In a chat that
 * moves up by as much in the same frame, the two cancel out and they stay where they are on screen. The words are
 * uncovered as the rows leave (a clip), so neither is ever drawn over the other.
 *
 * Kept by the block's key, not its element: recorded, the reply and its rows are other elements in another row.
 */
interface Place { /** From the top of the list. */ inList: number; /** How far it still was from there, and how fast it went. */ state: GlideState }
const places = new Map<string, Place>();

/** The rows keep 18px under what is above them (left-behind.tsx), and words come in from 12px lower (`.motion-enter`): nothing is covered until they are nearer than this. */
const GAP_PX = 6;
/** Further than this many view heights is no travel anybody could follow. */
const MAX_VIEWS = 2;
const REST: GlideState = { x: 0, v: 0 };

/** Where the block's box would be without a transform, from the top of `within`. */
function topIn(box: HTMLElement, within: Element, moved: number): number {
  return box.getBoundingClientRect().top - moved - within.getBoundingClientRect().top;
}

export function useGiveWay(ref: RefObject<HTMLElement | null>, key: string): void {
  useLayoutEffect(() => {
    const box = ref.current, row = box?.parentElement, list = box?.closest("[data-message-id]")?.parentElement;
    if (!box || !row || !list || typeof ResizeObserver === "undefined" || typeof box.animate !== "function") return;
    let running: Animation[] = [], from = REST;
    const known = places.get(key);
    /** By the animation's own time, which is the list's: another clock would put the two a frame apart. */
    const now = (): GlideState => running[0] ? glideAt(from, Number(running[0].currentTime ?? 0) / 1000) : REST;
    const stop = () => { for (const animation of running) animation.cancel(); running = []; };
    // (The list's own glide moves its rows' boxes, and with them this one: measured against its row, that cancels out.)
    const inRow = () => { const live = running.length ? new DOMMatrix(getComputedStyle(box).transform).m42 : 0; return topIn(box, row, live); };
    const inList = (at: number) => (row.parentElement ?? row).getBoundingClientRect().top - list.getBoundingClientRect().top + at;

    let last = inRow(), placed = inList(last), width = row.clientWidth;
    /** It was `by` further up a moment ago. */
    const giveWay = (by: number, { x, v }: GlideState) => {
      stop();
      const far = (list.closest("[data-slot=message-scroller-viewport]")?.clientHeight ?? innerHeight) * MAX_VIEWS;
      from = glideFrom(Math.max(-far, x - by), v);
      const steps = glideSteps(from), ms = glideMs(steps);
      const both = [box.animate(steps.map((y) => ({ transform: `translateY(${y.toFixed(2)}px)` })), { duration: ms })];
      const words = box.previousElementSibling;
      if (words) both.push(words.animate(steps.map((y) => ({ clipPath: `inset(-24px -24px ${Math.max(0, -y - GAP_PX).toFixed(2)}px -24px)` })), { duration: ms }));
      for (const animation of both) animation.startTime = document.timeline.currentTime;
      running = both;
      both[0]!.addEventListener("finish", () => { if (running === both) stop(); });
    };
    /** The reader opens or closes a step above: that moves what is under it frame by frame already. */
    const unfolding = () => [...row.getElementsByClassName("motion-reveal")].some((el) => el.hasAttribute("data-moving") && !box.contains(el));

    const moves = () => !document.hidden && !reducedMotion() && !stillOpening(list);

    // The same rows in another element: they go on from where they were.
    if (known && moves()) {
      const by = Math.max(0, inList(last) - known.inList);
      if (by >= 1 || Math.abs(known.state.x) >= 1) giveWay(by, known.state);
    }

    const sizes = new ResizeObserver(() => {
      const at = inRow(), by = at - last, wide = row.clientWidth;
      if (by >= 1 && wide === width && moves() && !unfolding()) giveWay(by, now());
      last = at; placed = inList(at); width = wide;
    });
    sizes.observe(row);
    // (Messages that load further up change only where it is in the list.)
    sizes.observe(list);
    return () => {
      sizes.disconnect();
      const left: Place = { inList: placed, state: now() };
      stop();
      // Its next element, if there is one, comes in this same commit.
      places.set(key, left);
      setTimeout(() => { if (places.get(key) === left) places.delete(key); });
    };
  }, [ref, key]);
}
