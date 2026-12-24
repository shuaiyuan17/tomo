import { useLayoutEffect, type RefObject } from "react";

/**
 * CSS gives a box whose text wraps all the room there is, not the width of its longest line. A snug box is
 * narrowed to that line. Its text wraps greedily (`text-wrap: wrap`), so the narrower box breaks its lines at
 * the same places and its height never changes: only its width is written, before the frame is painted.
 */

/** Wider than their longest line on purpose: they scroll sideways, or fill the box. */
const FILLS = "pre, table, hr";
/** Inline boxes whose end is past their text's. */
const PADDED = "code, [data-snug-pad]";
/** A label for a screen reader is clipped to a pixel, but its text still measures its full width. */
const UNSEEN = ".sr-only";

const boxes = new Map<Element, Set<HTMLElement>>();
let observer: ResizeObserver | undefined;

/** Where the content's furthest line ends (px), or undefined for a box to leave alone. */
function lineEnd(box: HTMLElement): number | undefined {
  if (box.querySelector(FILLS)) return undefined;
  let end = -Infinity;
  const range = document.createRange();
  const texts = document.createTreeWalker(box, NodeFilter.SHOW_TEXT);
  for (let node = texts.nextNode(); node; node = texts.nextNode()) {
    if (!node.nodeValue?.trim() || node.parentElement?.closest(UNSEEN)) continue;
    range.selectNodeContents(node);
    const padded = node.parentElement?.closest(PADDED);
    const pad = padded && box.contains(padded) ? parseFloat(getComputedStyle(padded).paddingRight) : 0;
    end = Math.max(end, range.getBoundingClientRect().right + pad);
  }
  return Number.isFinite(end) ? end : undefined;
}

/** All the reads, then all the writes: one layout however many boxes there are. */
function fitSnug(targets: Iterable<HTMLElement>): void {
  const all = [...targets];
  for (const box of all) if (box.style.width) box.style.width = "";
  const widths = all.map((box) => {
    const end = lineEnd(box);
    if (end === undefined) return undefined;
    const { left, width } = box.getBoundingClientRect();
    const snug = Math.ceil(end - left + parseFloat(getComputedStyle(box).paddingRight));
    return snug < width ? snug : undefined;
  });
  all.forEach((box, i) => { if (widths[i] !== undefined) box.style.width = `${widths[i]}px`; });
}

/**
 * A font that comes in late has other widths, in a row that may well keep its size: no resize would say so.
 * Each face is asked, as WebKit does not always send the set's `loadingdone`.
 */
function refitOnFonts(): void {
  for (const face of document.fonts ?? []) {
    if (face.status !== "loaded") face.loaded.then(() => fitSnug([...boxes.values()].flatMap((inRow) => [...inRow])), () => {});
  }
}

/**
 * Keeps `ref`'s box snug. Its message's row is what is watched: as wide as the column whatever the box's
 * width, it is reported once when it comes (before its first paint) and again when the column changes.
 */
export function useSnug(ref: RefObject<HTMLElement | null>, content: string): void {
  useLayoutEffect(() => {
    const box = ref.current, row = box?.closest("article");
    if (!box || !row || typeof ResizeObserver === "undefined") return;
    if (!observer) {
      observer = new ResizeObserver((entries) => fitSnug(entries.flatMap(({ target }) => [...boxes.get(target) ?? []])));
      refitOnFonts();
    }
    const inRow = boxes.get(row) ?? new Set();
    boxes.set(row, inRow.add(box));
    // Watched anew, so a changed text is reported even in a row of the same size.
    observer.unobserve(row);
    observer.observe(row);
    return () => {
      inRow.delete(box);
      if (inRow.size) return;
      boxes.delete(row);
      observer?.unobserve(row);
    };
  }, [ref, content]);
}
