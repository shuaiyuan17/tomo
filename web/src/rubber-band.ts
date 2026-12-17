import { useLayoutEffect, type RefObject } from "react";

/**
 * Safari's bounce. At an end of the list WebKit lets a trackpad (or a finger)
 * pull it past that end and springs it back by itself; meanwhile `scrollTop`
 * is beyond its range (above the largest one, or below 0). Any write of the
 * scroll position in that time ends the bounce on the spot, even a write of
 * the place it is springing back to. So nothing may put the list at an end it
 * is already past. (Chromium keeps its bounce to itself: it is never seen
 * past an end here.)
 */

/** The scroll position of the list's end. */
export const endOf = (el: HTMLElement) => Math.max(0, el.scrollHeight - el.clientHeight);
/** How far past its end the list is pulled now (px). */
export const pastEnd = (el: HTMLElement) => Math.max(0, el.scrollTop - endOf(el));

/** The Message Scroller follows the end with `scrollTo`, also while the list is past it: those calls do nothing then. */
export function useRubberBand(view: RefObject<HTMLElement | null>): void {
  useLayoutEffect(() => {
    const el = view.current;
    if (!el || typeof el.scrollTo !== "function") return;
    const scrollTo = (to?: ScrollToOptions | number, y?: number) => {
      const options = typeof to === "object" ? to : { left: to, top: y };
      if (options.top !== undefined && pastEnd(el) > 0.5 && options.top >= endOf(el) - 0.5) return;
      (Element.prototype.scrollTo as (options: ScrollToOptions) => void).call(el, options);
    };
    el.scrollTo = scrollTo as typeof el.scrollTo;
    return () => { delete (el as Partial<HTMLElement>).scrollTo; };
  }, [view]);
}
